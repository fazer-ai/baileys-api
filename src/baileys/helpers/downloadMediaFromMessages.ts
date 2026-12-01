import { createHash } from "node:crypto";
import { unlink, utimes } from "node:fs/promises";
import path from "node:path";
import {
  type BaileysEventMap,
  downloadContentFromMessage,
  type MediaType,
  normalizeMessageContent,
  type proto,
} from "@whiskeysockets/baileys";
import { file } from "bun";
import { preprocessAudio } from "@/baileys/helpers/preprocessAudio";
import { incarnationId, instanceId } from "@/cluster/identity";
import { getInstance, startedAt } from "@/cluster/instanceRegistry";
import { mediaClaimKey, mediaOwnerKey, mediaRecordKey } from "@/cluster/keys";
import config from "@/config";
import { asyncSleep } from "@/helpers/asyncSleep";
import { errorToString } from "@/helpers/errorToString";
import logger from "@/lib/logger";
import redis from "@/lib/redis";

type MediaMessage =
  | proto.Message.IImageMessage
  | proto.Message.IAudioMessage
  | proto.Message.IVideoMessage
  | proto.Message.IDocumentMessage;

const CONCURRENCY = 3;

// How long a claim on a message's media lives. It has to outlast the slowest
// download it guards (a large video from the WhatsApp CDN, then ffmpeg for
// audio), and it is what frees the file for another connection when the
// holder dies mid-download.
const CLAIM_TTL_SECONDS = 120;
// How a connection that lost the claim waits for the holder's file: polling
// the record every CLAIM_POLL_INTERVAL_MS. A holder that keeps the claim for
// CLAIM_MAX_POLLS polls (90s) loses it to one of the waiters, elected by a
// compare-and-set, instead of every waiter downloading at once.
const CLAIM_POLL_INTERVAL_MS = 500;
const CLAIM_MAX_POLLS = 180;
// A connection of this process waits this long on another one's download
// before going its own way; the claim's lifetime bounds it for the same
// reason.
const SHARED_DOWNLOAD_TIMEOUT_MS = CLAIM_TTL_SECONDS * 1000;

const RELEASE_CLAIM_SCRIPT = `-- media-claim release-if-ours
if redis.call("GET", KEYS[1]) == ARGV[1] then
  redis.call("DEL", KEYS[1])
  return 1
end
return 0`;

// Renews the retention of a stored file's keys only while they still describe
// that file: KEYS=[owner, record], ARGV=[this instance, the record as read,
// ttl seconds or "0" to persist]. Answers 0 when the route was replaced or
// expired in between, which the caller treats as a miss.
const RENEW_RECORD_SCRIPT = `-- media-record-renew
if redis.call("GET", KEYS[1]) ~= ARGV[1] or redis.call("GET", KEYS[2]) ~= ARGV[2] then
  return 0
end
if ARGV[3] == "0" then
  redis.call("PERSIST", KEYS[1])
  redis.call("PERSIST", KEYS[2])
else
  redis.call("EXPIRE", KEYS[1], ARGV[3])
  redis.call("EXPIRE", KEYS[2], ARGV[3])
end
return 1`;

// KEYS[1]=claim, ARGV[1]=the holder observed for the whole wait, ARGV[2]=our
// token, ARGV[3]=ttl. Only one waiter can replace a given holder.
const TAKE_OVER_CLAIM_SCRIPT = `-- media-claim steal-if-stale
if redis.call("GET", KEYS[1]) == ARGV[1] then
  redis.call("SET", KEYS[1], ARGV[2], "EX", ARGV[3])
  return 1
end
return 0`;

type MediaRecord = {
  owner: string;
  // The owner's startedAt when it stored the file: a restart (a new volume
  // included) publishes another one, and the record stops matching.
  ownerStartedAt: number;
  fingerprint: string;
  mediaType: MediaType;
  storedSha256: string;
  storedAt: number;
};

// Where a message's media ended up: on this instance's disk (with its bytes),
// or on another live worker's disk, which the proxy reaches through the
// owner key. `verified` is false for bytes this call downloaded but could not
// match to the message's fileSha256: they serve the call that downloaded
// them and nobody else.
type StoredMedia = { local: boolean; verified: boolean; buffer?: Buffer };

type MediaRequest = {
  messageId: string;
  // fileSha256 of the media, base64, which the downloaded plaintext is
  // checked against.
  fileSha256: string | null;
  // fileSha256 plus a digest of the mediaKey. Two messages share a download
  // or a stored file only when both match: the hash alone is chosen by the
  // sender, while the mediaKey is what it takes to decrypt the attachment,
  // so no message gets bytes it could not have downloaded itself. Null when
  // either is missing: such media is never shared.
  fingerprint: string | null;
  // The caller puts the bytes inline in its webhook, so a copy on another
  // worker does not serve it: it needs the file on this instance.
  needsLocalCopy: boolean;
  filePath: string;
  mediaMessage: MediaMessage;
  mediaType: MediaType;
};

// Every member of a group receives a message under the same key.id, so the
// connections of this process that are in the same group would each download,
// decrypt and write the same file. The first one does the work, the others
// await the same promise.
const inFlight = new Map<string, Promise<StoredMedia>>();

let claimCounter = 0;

export async function downloadMediaFromMessages(
  messages: BaileysEventMap["messages.upsert"]["messages"],
  options?: {
    includeMedia?: boolean;
  },
): Promise<Record<string, string> | null> {
  const downloadedMedia: Record<string, string> = {};
  const mediaDir = path.resolve(process.cwd(), "media");
  const includeMedia = options?.includeMedia === true;

  const downloadableMessages = messages.filter(
    ({ key, message }) =>
      key.id && message && extractMediaMessage(message).mediaMessage,
  );

  if (downloadableMessages.length === 0) {
    return null;
  }

  for (let i = 0; i < downloadableMessages.length; i += CONCURRENCY) {
    const chunk = downloadableMessages.slice(i, i + CONCURRENCY);
    const results = await Promise.allSettled(
      chunk.map(async ({ key, message }) => {
        if (!key.id || !message) {
          return;
        }

        const { mediaMessage, mediaType } = extractMediaMessage(message);
        if (!mediaMessage || !mediaType) {
          return;
        }

        const filePath = path.join(mediaDir, `${key.id}`);
        const stored = await storeMediaOnce({
          messageId: key.id,
          ...mediaIdentity(mediaMessage),
          needsLocalCopy: includeMedia,
          filePath,
          mediaMessage,
          mediaType,
        });

        if (mediaType === "audio") {
          // The stored file is the preprocessed one whichever connection
          // downloaded it. Mutating the extracted node also updates the
          // webhook payload for wrapped audio (e.g. ephemeral), since it is
          // the same reference.
          mediaMessage.mimetype = "audio/ogg; codecs=opus";
        }

        if (includeMedia && stored.buffer) {
          downloadedMedia[key.id] = stored.buffer.toString("base64");
        }
      }),
    );

    for (const result of results) {
      if (result.status === "rejected") {
        logger.error(
          "Failed to download media: %s",
          errorToString(result.reason),
        );
      }
    }
  }

  return Object.keys(downloadedMedia).length > 0 ? downloadedMedia : null;
}

function asBase64(
  value: Uint8Array | string | null | undefined,
): string | null {
  if (!value || value.length === 0) {
    return null;
  }
  return typeof value === "string"
    ? value
    : Buffer.from(value).toString("base64");
}

function mediaIdentity(mediaMessage: MediaMessage): {
  fileSha256: string | null;
  fingerprint: string | null;
} {
  const fileSha256 = asBase64(mediaMessage.fileSha256);
  const mediaKey = asBase64(mediaMessage.mediaKey);
  if (!fileSha256 || !mediaKey) {
    return { fileSha256, fingerprint: null };
  }
  const mediaKeyDigest = createHash("sha256")
    .update(Buffer.from(mediaKey, "base64"))
    .digest("base64");
  return { fileSha256, fingerprint: `${fileSha256}.${mediaKeyDigest}` };
}

function sha256(buffer: Buffer): Buffer {
  return createHash("sha256").update(buffer).digest();
}

async function storeMediaOnce(request: MediaRequest): Promise<StoredMedia> {
  if (!request.fingerprint) {
    return downloadAndStore(request, null);
  }

  // The inline preference is not part of the key: every result of a local
  // download serves both kinds of caller, and an inline caller that gets a
  // copy on another worker retries below.
  const shareKey = [
    request.messageId,
    request.fingerprint,
    request.mediaType,
  ].join(":");
  // A waiter gets one takeover: when the shared download fails, outlives
  // SHARED_DOWNLOAD_TIMEOUT_MS, returns bytes it could not verify, or a copy
  // this caller cannot use, the first waiter to resume starts its own (with
  // its own media metadata) and the rest join it.
  for (let attempt = 0; ; attempt += 1) {
    const running = inFlight.get(shareKey);
    if (!running) {
      return startShared(shareKey, request);
    }
    try {
      const shared = await running;
      const usable =
        shared.verified && (shared.local || !request.needsLocalCopy);
      if (usable || attempt > 0) {
        if (usable) {
          return shared;
        }
        return downloadAndStore(request, null);
      }
    } catch (error) {
      if (attempt > 0) {
        throw error;
      }
    }
  }
}

// Runs the resolution for `shareKey` and lists it for the other connections
// of this process. The entry is bounded on its own, whether or not anyone
// waits on it, so a download that never settles cannot hold it forever; the
// call that started it still waits for the real outcome, as before.
function startShared(
  shareKey: string,
  request: MediaRequest,
): Promise<StoredMedia> {
  const work = resolveMedia(request);
  const entry = withDeadline(work, SHARED_DOWNLOAD_TIMEOUT_MS);
  inFlight.set(shareKey, entry);
  const forget = () => {
    // A late settle must not drop the entry of a replacement that a waiter
    // installed after this one timed out.
    if (inFlight.get(shareKey) === entry) {
      inFlight.delete(shareKey);
    }
  };
  entry.then(forget, forget);
  return work;
}

function withDeadline<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`shared media download exceeded ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

// Reuses the file when it is already stored where this caller can use it,
// waits while another connection holds the claim, and downloads it otherwise.
async function resolveMedia(request: MediaRequest): Promise<StoredMedia> {
  // A caller that needs a local copy gains nothing from another worker's
  // download, so it coordinates only with the connections of this instance.
  const claimKey = mediaClaimKey(
    [
      request.messageId,
      request.fingerprint,
      request.mediaType,
      request.needsLocalCopy ? instanceId : "any",
    ].join(":"),
  );
  let holder: string | null = null;
  let polls = 0;
  // The record found on the first lookup, if any: another worker's copy is
  // only trusted when its record is not that one (see findStoredMedia).
  let firstRecord: string | null | undefined;

  for (;;) {
    const lookup = await findStoredMedia(request, firstRecord);
    if (firstRecord === undefined) {
      firstRecord = lookup.rawRecord;
    }
    const stored = lookup.stored;
    if (stored) {
      return stored;
    }

    const claim = await claimDownload(claimKey);
    if (claim.kind === "unavailable") {
      // Without Redis there is nobody to coordinate with: download as before
      // this claim existed rather than lose the media.
      return downloadAndStore(request, null);
    }
    if (claim.kind === "won") {
      // The holder this call was waiting on may have stored the file and
      // released the claim between the check above and the claim.
      const { stored: storedMeanwhile } = await findStoredMedia(
        request,
        firstRecord,
      );
      if (storedMeanwhile) {
        await releaseClaim(claimKey, claim.token);
        return storedMeanwhile;
      }
      return downloadAndStore(request, { key: claimKey, token: claim.token });
    }

    if (claim.holder !== holder) {
      holder = claim.holder;
      polls = 0;
    }
    polls += 1;
    if (holder && polls > CLAIM_MAX_POLLS) {
      const token = await takeOverClaim(claimKey, holder);
      if (token) {
        logger.warn(
          "Media %s claimed by %s for %dms; downloading it here",
          request.messageId,
          holder,
          CLAIM_POLL_INTERVAL_MS * CLAIM_MAX_POLLS,
        );
        return downloadAndStore(request, { key: claimKey, token });
      }
      // Another waiter took it over: wait for that one.
      polls = 0;
    }

    await asyncSleep(CLAIM_POLL_INTERVAL_MS);
  }
}

// Whether the media is stored where this caller can serve it from. Any doubt
// answers null, which downloads it again: a duplicate download costs time, a
// webhook pointing at the wrong bytes or at a file nobody can serve loses the
// media.
//
// A file on another worker is reused only when this call watched it being
// stored: its record is not the one this call found on its first lookup
// (undefined: this is the first lookup, so nothing remote is trusted yet),
// and the run of the owner's process that wrote it is alive now. Nothing here
// can ask the owner whether a file it stored earlier is still on its disk (a
// different sweep setting, a replaced volume), so an earlier record is never
// trusted for another worker's copy, and the comparison is between records,
// not between two machines' clocks. What makes a watched record proof is the
// owner's side of the rule: downloadAndStore removes a record before touching
// the file it names. The members of a group receive a message within seconds
// of each other, which is the case this exists for.
async function findStoredMedia(
  request: MediaRequest,
  firstRecord: string | null | undefined,
): Promise<{ stored: StoredMedia | null; rawRecord: string | null }> {
  const { messageId } = request;
  let rawRecord: string | null = null;
  const miss = () => ({ stored: null, rawRecord });
  try {
    // One read of both keys: the proxy routes by the owner key, so the
    // record is only trusted while it names the same owner.
    const [owner, raw] = (await redis
      .multi()
      .get(mediaOwnerKey(messageId))
      .get(mediaRecordKey(messageId))
      .exec()) as unknown as [string | null, string | null];
    rawRecord = raw;
    if (!owner || !rawRecord) {
      return miss();
    }
    const record = JSON.parse(rawRecord) as MediaRecord;
    if (
      record.owner !== owner ||
      record.fingerprint !== request.fingerprint ||
      record.mediaType !== request.mediaType
    ) {
      return miss();
    }

    if (owner === instanceId) {
      // The file under the id is rewritten by any message that reuses the
      // id, including one stored while Redis was out of reach, so the bytes
      // on disk are checked against the record rather than trusted.
      const stored = file(request.filePath);
      if (!(await stored.exists())) {
        return miss();
      }
      const buffer = Buffer.from(await stored.arrayBuffer());
      if (sha256(buffer).toString("hex") !== record.storedSha256) {
        return miss();
      }
      if (!(await renewRetention(request, rawRecord))) {
        return miss();
      }
      return { stored: { local: true, verified: true, buffer }, rawRecord };
    }

    // Only a worker behind the proxy can hand out a file stored on another
    // instance.
    if (request.needsLocalCopy || config.cluster.role !== "worker") {
      return miss();
    }
    if (firstRecord === undefined || firstRecord === rawRecord) {
      return miss();
    }
    const ownerInfo = await getInstance(owner);
    if (ownerInfo?.startedAt !== record.ownerStartedAt) {
      return miss();
    }
    return { stored: { local: false, verified: true }, rawRecord };
  } catch (error) {
    logger.warn(
      "Failed to check stored media %s: %s",
      messageId,
      errorToString(error),
    );
    return miss();
  }
}

// A reused file is a new webhook pointing at it, so it gets the retention a
// fresh download would have: the sweep reads the file's mtime, the proxy the
// owner key's TTL. Answers false when the keys no longer describe this file.
async function renewRetention(
  request: MediaRequest,
  rawRecord: string,
): Promise<boolean> {
  const renewed = await redis.eval(RENEW_RECORD_SCRIPT, {
    keys: [mediaOwnerKey(request.messageId), mediaRecordKey(request.messageId)],
    arguments: [instanceId, rawRecord, String(ownerKeyTtlSeconds() ?? 0)],
  });
  if (renewed !== 1) {
    return false;
  }
  const now = new Date();
  await utimes(request.filePath, now, now);
  return true;
}

// The owner key's lifetime. With cleanup enabled the TTL covers the disk
// window padded by one sweep interval — a file only leaves the disk when the
// NEXT cleanup pass runs, so the routing key must outlive maxAgeHours by up
// to that long. With cleanup disabled the file is retained indefinitely, so
// the routing key must persist too (null).
function ownerKeyTtlSeconds(): number | null {
  if (!config.media.cleanupEnabled) {
    return null;
  }
  // Redis takes whole seconds; maxAgeHours can be fractional.
  return Math.ceil(
    config.media.maxAgeHours * 3600 + config.media.cleanupIntervalMs / 1000,
  );
}

type Claim =
  | { kind: "won"; token: string }
  | { kind: "lost"; holder: string | null }
  | { kind: "unavailable" };

function nextClaimToken(): string {
  claimCounter += 1;
  return `${instanceId}#${incarnationId}#${claimCounter.toString(36)}`;
}

async function claimDownload(claimKey: string): Promise<Claim> {
  const token = nextClaimToken();
  try {
    const result = await redis.set(claimKey, token, {
      condition: "NX",
      expiration: { type: "EX", value: CLAIM_TTL_SECONDS },
    });
    if (result === "OK") {
      return { kind: "won", token };
    }
    return { kind: "lost", holder: await redis.get(claimKey) };
  } catch (error) {
    logger.warn(
      "Failed to claim media %s, downloading without a claim: %s",
      claimKey,
      errorToString(error),
    );
    return { kind: "unavailable" };
  }
}

async function takeOverClaim(
  claimKey: string,
  holder: string,
): Promise<string | null> {
  const token = nextClaimToken();
  try {
    const result = await redis.eval(TAKE_OVER_CLAIM_SCRIPT, {
      keys: [claimKey],
      arguments: [holder, token, String(CLAIM_TTL_SECONDS)],
    });
    return result === 1 ? token : null;
  } catch (error) {
    logger.warn(
      "Failed to take over media claim %s: %s",
      claimKey,
      errorToString(error),
    );
    return null;
  }
}

// Deletes the claim only while it is still this attempt's: one that expired
// and was taken by another connection is that connection's to release.
async function releaseClaim(claimKey: string, token: string) {
  try {
    await redis.eval(RELEASE_CLAIM_SCRIPT, {
      keys: [claimKey],
      arguments: [token],
    });
  } catch (error) {
    logger.warn(
      "Failed to release media claim %s: %s",
      claimKey,
      errorToString(error),
    );
  }
}

async function downloadAndStore(
  request: MediaRequest,
  claim: { key: string; token: string } | null,
): Promise<StoredMedia> {
  const { messageId, filePath, mediaMessage, mediaType } = request;
  try {
    const stream = await downloadContentFromMessage(mediaMessage, mediaType);
    let fileBuffer = await streamToBuffer(stream);

    // The download is decrypted with the message's key and never checked
    // against its fileSha256, so a record is only published, and the bytes
    // only shared, when they really have the hash they will be matched by.
    // Media that cannot be shared is never hashed: a large video blocks the
    // event loop for the whole pass.
    const plaintextDigest =
      request.fingerprint === null ? null : sha256(fileBuffer);
    const verified =
      plaintextDigest !== null &&
      plaintextDigest.toString("base64") === request.fileSha256;

    if (mediaType === "audio") {
      fileBuffer = await preprocessAudio(fileBuffer, "ogg-low");
    }

    // A record vouches for the file it names to the other workers, which
    // never look at the file themselves, so it goes before the file is
    // touched. A worker that cannot remove it leaves the file alone; in
    // standalone nobody trusts a record without hashing the file, so the
    // write goes ahead as before.
    try {
      await redis.del(mediaRecordKey(messageId));
    } catch (error) {
      if (config.cluster.role === "worker") {
        throw error;
      }
    }

    await file(filePath).write(fileBuffer);

    // The file lives on this instance's local disk; record who has it so
    // a proxy can route GET /media/:messageId here. The record goes in the
    // same transaction, or is dropped there when these bytes cannot be
    // vouched for.
    const ttl = ownerKeyTtlSeconds();
    const expiration =
      ttl === null
        ? undefined
        : { expiration: { type: "EX" as const, value: ttl } };
    try {
      const transaction = redis.multi();
      if (verified && request.fingerprint && plaintextDigest) {
        const storedDigest =
          mediaType === "audio" ? sha256(fileBuffer) : plaintextDigest;
        const record: MediaRecord = {
          owner: instanceId,
          ownerStartedAt: startedAt,
          fingerprint: request.fingerprint,
          mediaType,
          storedSha256: storedDigest.toString("hex"),
          storedAt: Date.now(),
        };
        transaction.set(
          mediaRecordKey(messageId),
          JSON.stringify(record),
          expiration,
        );
      } else {
        transaction.del(mediaRecordKey(messageId));
      }
      transaction.set(mediaOwnerKey(messageId), instanceId, expiration);
      await transaction.exec();
    } catch (error) {
      if (config.cluster.role === "worker") {
        // Behind a proxy the owner key is the only route to this file —
        // without it the blob is unreachable garbage. Remove it and fail
        // the download so the error is visible instead of silent.
        await unlink(filePath).catch(() => {});
        throw error;
      }
      // Standalone serves media straight from local disk; the key is
      // only a routing hint, so keep the file and just log.
      logger.warn(
        "Failed to record media owner for %s: %s",
        messageId,
        errorToString(error),
      );
    }

    return { local: true, verified, buffer: fileBuffer };
  } finally {
    // The record, written above, is what the waiting connections read; the
    // claim only has to last until then. On failure, releasing it lets the
    // next connection that polls take the download over.
    if (claim) {
      await releaseClaim(claim.key, claim.token);
    }
  }
}

// normalizeMessageContent unwraps ephemeral, view-once, edited,
// documentWithCaption and album child (associatedChildMessage) containers.
// lottieStickerMessage is not in its wrapper list on 7.0.0-rc14, so unwrap
// it manually afterwards.
function unwrapMessageContent(message: proto.IMessage): proto.IMessage {
  const normalized = normalizeMessageContent(message) ?? message;
  return normalized.lottieStickerMessage?.message ?? normalized;
}

function extractMediaMessage(message: proto.IMessage): {
  mediaMessage: MediaMessage | null;
  mediaType: MediaType | null;
} {
  const content = unwrapMessageContent(message);

  const mediaMapping: [keyof proto.IMessage, MediaType][] = [
    ["imageMessage", "image"],
    ["stickerMessage", "sticker"],
    ["videoMessage", "video"],
    ["audioMessage", "audio"],
    ["documentMessage", "document"],
  ];

  for (const [field, type] of mediaMapping) {
    if (content[field]) {
      return {
        mediaMessage: content[field] as MediaMessage,
        mediaType: type,
      };
    }
  }

  return (
    extractHeaderMediaMessage(content) ?? {
      mediaMessage: null,
      mediaType: null,
    }
  );
}

// "Rich" messages (template / interactive / buttons) can carry a media header
// nested inside their payload instead of at the top level, e.g. an invoice PDF
// in a template header. Surface it so it is downloaded and served like any
// other attachment.
function extractHeaderMediaMessage(message: proto.IMessage): {
  mediaMessage: MediaMessage;
  mediaType: MediaType;
} | null {
  const headers = [
    message.templateMessage?.hydratedFourRowTemplate,
    message.templateMessage?.hydratedTemplate,
    message.interactiveMessage?.header,
    message.templateMessage?.interactiveMessageTemplate?.header,
    message.buttonsMessage,
  ];

  // Rich headers only carry image, video, or document attachments; audio and
  // stickers don't appear in these header positions, so they're omitted here.
  const headerMapping: [string, MediaType][] = [
    ["imageMessage", "image"],
    ["videoMessage", "video"],
    ["documentMessage", "document"],
  ];

  // A non-null header container doesn't guarantee it carries media, so scan
  // every candidate instead of committing to the first non-null one. The media
  // may live in a later container.
  for (const header of headers) {
    if (!header) {
      continue;
    }
    for (const [field, type] of headerMapping) {
      const node = (header as Record<string, unknown>)[field];
      if (node) {
        return { mediaMessage: node as MediaMessage, mediaType: type };
      }
    }
  }

  return null;
}

async function streamToBuffer(stream: AsyncIterable<Buffer>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
