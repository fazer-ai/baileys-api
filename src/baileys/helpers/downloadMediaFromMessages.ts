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
import { instanceId } from "@/cluster/identity";
import { mediaOwnerKey, mediaRecordKey } from "@/cluster/keys";
import config from "@/config";
import { errorToString } from "@/helpers/errorToString";
import logger from "@/lib/logger";
import redis from "@/lib/redis";

type MediaMessage =
  | proto.Message.IImageMessage
  | proto.Message.IAudioMessage
  | proto.Message.IVideoMessage
  | proto.Message.IDocumentMessage;

const CONCURRENCY = 3;

// How long a connection of this process waits on another one's download of
// the same media before going its own way. It bounds a CDN stream or an
// ffmpeg run that never settles; a real download of a large video fits well
// inside it.
const SHARED_DOWNLOAD_TIMEOUT_MS = 120_000;

// How long the record lookup may take before it counts as a miss. A Redis
// that is reconnecting would otherwise hold the download behind it while the
// message's media URL ages.
const RECORD_LOOKUP_TIMEOUT_MS = 2_000;

// Points the route at this instance again and renews the record, only while
// the record still describes the file this call verified: KEYS=[owner,
// record], ARGV=[this instance, the record as read, ttl seconds or "0" to
// persist]. Answers 0 when the record changed or expired in between, which
// the caller treats as a miss.
const RENEW_RECORD_SCRIPT = `-- media-record-renew
if redis.call("GET", KEYS[2]) ~= ARGV[2] then
  return 0
end
if ARGV[3] == "0" then
  redis.call("SET", KEYS[1], ARGV[1])
  redis.call("PERSIST", KEYS[2])
else
  redis.call("SET", KEYS[1], ARGV[1], "EX", ARGV[3])
  redis.call("EXPIRE", KEYS[2], ARGV[3])
end
return 1`;

// What this instance stored under a message id, under a key of its own. Only
// the instance that wrote it reads it back, and only after hashing the file
// on its own disk: a copy on another worker is never reused, since nothing
// here can confirm with that worker that the file is still there.
type MediaRecord = {
  fingerprint: string;
  mediaType: MediaType;
  storedSha256: string;
};

// The media on this instance's disk, with its bytes. `verified` is false for
// bytes this call downloaded but could not match to the message's fileSha256:
// they serve the call that downloaded them and nobody else.
type StoredMedia = { verified: boolean; buffer: Buffer };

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
  filePath: string;
  mediaMessage: MediaMessage;
  mediaType: MediaType;
};

// Every member of a group receives a message under the same key.id, so the
// connections of this process that are in the same group would each download,
// decrypt and write the same file. The first one does the work, the others
// await the same promise; one that arrives after it settled finds the stored
// file through the record.
const inFlight = new Map<string, Promise<StoredMedia>>();

export async function downloadMediaFromMessages(
  messages: BaileysEventMap["messages.upsert"]["messages"],
  options?: {
    includeMedia?: boolean;
  },
): Promise<Record<string, string> | null> {
  const downloadedMedia: Record<string, string> = {};
  const mediaDir = path.resolve(process.cwd(), "media");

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

        const stored = await storeMediaOnce({
          messageId: key.id,
          ...mediaIdentity(mediaMessage),
          filePath: path.join(mediaDir, `${key.id}`),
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

        if (options?.includeMedia) {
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

// Hashes in slices and yields to the event loop between them, so a large
// video or document does not stall the sockets, HTTP requests and other
// connections' webhooks for the whole pass.
const HASH_SLICE_BYTES = 1024 * 1024;

async function sha256(chunks: Iterable<Uint8Array>): Promise<Buffer> {
  const hash = createHash("sha256");
  for (const chunk of chunks) {
    for (let offset = 0; offset < chunk.length; offset += HASH_SLICE_BYTES) {
      hash.update(chunk.subarray(offset, offset + HASH_SLICE_BYTES));
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  return hash.digest();
}

async function storeMediaOnce(request: MediaRequest): Promise<StoredMedia> {
  if (!request.fingerprint) {
    return downloadAndStore(request);
  }

  const shareKey = [
    request.messageId,
    request.fingerprint,
    request.mediaType,
  ].join(":");
  // A waiter gets one takeover: when the shared download fails, outlives
  // SHARED_DOWNLOAD_TIMEOUT_MS or returns bytes it could not verify, the
  // first waiter to resume starts its own (with its own media metadata) and
  // the rest join it.
  for (let attempt = 0; ; attempt += 1) {
    const running = inFlight.get(shareKey);
    if (!running) {
      return startShared(shareKey, request);
    }
    try {
      const shared = await running;
      if (shared.verified) {
        return shared;
      }
      if (attempt > 0) {
        return downloadAndStore(request);
      }
    } catch {
      // Past the shared attempts this caller still tries its own media
      // metadata: its URL may work where the others' did not.
      if (attempt > 0) {
        return downloadAndStore(request);
      }
    }
  }
}

// Runs the lookup and download for `shareKey` and lists it for the other
// connections of this process. The entry is bounded on its own, whether or
// not anyone waits on it, so a download that never settles cannot hold it
// forever; the call that started it still waits for the real outcome, as
// before.
function startShared(
  shareKey: string,
  request: MediaRequest,
): Promise<StoredMedia> {
  const work = findOrDownload(request);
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

async function findOrDownload(request: MediaRequest): Promise<StoredMedia> {
  return (await findStoredMedia(request)) ?? downloadAndStore(request);
}

// The file this instance stored for the same media, when its record says so
// and the bytes on disk still hash to what the record names. Any doubt
// answers null, which downloads it again: a duplicate download costs time, a
// webhook pointing at the wrong bytes loses the media.
async function findStoredMedia(
  request: MediaRequest,
): Promise<StoredMedia | null> {
  const { messageId } = request;
  if (!redis.isReady) {
    return null;
  }
  try {
    const rawRecord = await redis
      .withAbortSignal(AbortSignal.timeout(RECORD_LOOKUP_TIMEOUT_MS))
      .get(mediaRecordKey(instanceId, messageId));
    if (!rawRecord) {
      return null;
    }
    const record = JSON.parse(rawRecord) as MediaRecord;
    if (
      record.fingerprint !== request.fingerprint ||
      record.mediaType !== request.mediaType
    ) {
      return null;
    }

    // The file under the id is rewritten by any message that reuses the id,
    // including one stored while Redis was out of reach, so the bytes on
    // disk are checked against the record rather than trusted.
    const stored = file(request.filePath);
    if (!(await stored.exists())) {
      return null;
    }
    const buffer = Buffer.from(await stored.arrayBuffer());
    if ((await sha256([buffer])).toString("hex") !== record.storedSha256) {
      return null;
    }
    if (!(await renewRetention(request, rawRecord))) {
      return null;
    }
    return { verified: true, buffer };
  } catch (error) {
    logger.warn(
      "Failed to check stored media %s: %s",
      messageId,
      errorToString(error),
    );
    return null;
  }
}

// A reused file is a new webhook pointing at it, so it gets what a fresh
// download would have: the route (another worker that stored its own copy
// since may have taken it), and the retention the sweep reads from the file's
// mtime and the proxy from the owner key's TTL. Answers false when the record
// no longer describes this file.
async function renewRetention(
  request: MediaRequest,
  rawRecord: string,
): Promise<boolean> {
  const renewed = await redis.eval(RENEW_RECORD_SCRIPT, {
    keys: [
      mediaOwnerKey(request.messageId),
      mediaRecordKey(instanceId, request.messageId),
    ],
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

async function downloadAndStore(request: MediaRequest): Promise<StoredMedia> {
  const { messageId, filePath, mediaMessage, mediaType } = request;
  const stream = await downloadContentFromMessage(mediaMessage, mediaType);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  let fileBuffer: Buffer = Buffer.concat(chunks);

  // The download is decrypted with the message's key and never checked
  // against its fileSha256, so a record is only published, and the bytes
  // only shared, when they really have the hash they will be matched by.
  // Media that cannot be shared is never hashed.
  const plaintextDigest =
    request.fingerprint === null ? null : await sha256(chunks);
  const verified =
    plaintextDigest !== null &&
    plaintextDigest.toString("base64") === request.fileSha256;

  if (mediaType === "audio") {
    fileBuffer = await preprocessAudio(fileBuffer, "ogg-low");
  }

  await file(filePath).write(fileBuffer);

  // The file lives on this instance's local disk; record who has it so a
  // proxy can route GET /media/:messageId here. The record goes in the same
  // transaction, or is dropped there when these bytes cannot be vouched for.
  const ttl = ownerKeyTtlSeconds();
  const expiration =
    ttl === null
      ? undefined
      : { expiration: { type: "EX" as const, value: ttl } };
  try {
    const transaction = redis.multi();
    if (verified && request.fingerprint && plaintextDigest) {
      const storedDigest =
        mediaType === "audio" ? await sha256([fileBuffer]) : plaintextDigest;
      const record: MediaRecord = {
        fingerprint: request.fingerprint,
        mediaType,
        storedSha256: storedDigest.toString("hex"),
      };
      transaction.set(
        mediaRecordKey(instanceId, messageId),
        JSON.stringify(record),
        expiration,
      );
    } else {
      transaction.del(mediaRecordKey(instanceId, messageId));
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

  return { verified, buffer: fileBuffer };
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
