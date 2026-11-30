import { unlink } from "node:fs/promises";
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
import { isInstanceAlive } from "@/cluster/instanceRegistry";
import {
  mediaClaimKey,
  mediaFingerprintKey,
  mediaOwnerKey,
} from "@/cluster/keys";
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
// the owner key every CLAIM_POLL_INTERVAL_MS. A holder that keeps the claim
// for CLAIM_MAX_POLLS polls (90s) loses it to one of the waiters, elected by
// a compare-and-set, instead of every waiter downloading at once.
const CLAIM_POLL_INTERVAL_MS = 500;
const CLAIM_MAX_POLLS = 180;

const RELEASE_CLAIM_SCRIPT = `-- media-claim release-if-ours
if redis.call("GET", KEYS[1]) == ARGV[1] then
  redis.call("DEL", KEYS[1])
  return 1
end
return 0`;

// KEYS[1]=claim, ARGV[1]=the holder observed for the whole wait, ARGV[2]=our
// token, ARGV[3]=ttl. Only one waiter can replace a given holder.
const TAKE_OVER_CLAIM_SCRIPT = `-- media-claim steal-if-stale
if redis.call("GET", KEYS[1]) == ARGV[1] then
  redis.call("SET", KEYS[1], ARGV[2], "EX", ARGV[3])
  return 1
end
return 0`;

// Where a message's media ended up: on this instance's disk (with the bytes
// when this call just downloaded them), or on another live worker's disk,
// which the proxy reaches through the owner key.
type StoredMedia = { local: boolean; buffer?: Buffer };

type MediaRequest = {
  messageId: string;
  // fileSha256 of the media, base64. Null when the message does not carry
  // one: such media is never shared, since nothing proves two copies match.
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
          fingerprint: mediaFingerprint(mediaMessage),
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

        if (includeMedia) {
          // needsLocalCopy makes every result local here; the bytes are only
          // read back when another call of this process downloaded them.
          const buffer =
            stored.buffer ?? Buffer.from(await file(filePath).arrayBuffer());
          downloadedMedia[key.id] = buffer.toString("base64");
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

function mediaFingerprint(mediaMessage: MediaMessage): string | null {
  const hash = mediaMessage.fileSha256;
  if (!hash || hash.length === 0) {
    return null;
  }
  return typeof hash === "string" ? hash : Buffer.from(hash).toString("base64");
}

async function storeMediaOnce(request: MediaRequest): Promise<StoredMedia> {
  if (!request.fingerprint) {
    return downloadAndStore(request, null);
  }

  const shareKey = `${request.messageId}:${request.fingerprint}:${request.needsLocalCopy}`;
  // A waiter gets one takeover: when the shared download fails, the first
  // waiter to resume starts its own (with its own media metadata) and the
  // rest join it, instead of every webhook of the group going out without
  // the media because of one transient CDN error.
  for (let attempt = 0; ; attempt += 1) {
    const running = inFlight.get(shareKey);
    if (!running) {
      const work = resolveMedia(request);
      inFlight.set(shareKey, work);
      work.then(
        () => inFlight.delete(shareKey),
        () => inFlight.delete(shareKey),
      );
      return work;
    }
    try {
      return await running;
    } catch (error) {
      if (attempt > 0) {
        throw error;
      }
    }
  }
}

// Reuses the file when it is already stored where this caller can use it,
// waits while another connection holds the claim, and downloads it otherwise.
async function resolveMedia(request: MediaRequest): Promise<StoredMedia> {
  const claimKey = mediaClaimKey(`${request.messageId}:${request.fingerprint}`);
  let holder: string | null = null;
  let polls = 0;

  for (;;) {
    const stored = await findStoredMedia(request);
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
      const storedMeanwhile = await findStoredMedia(request);
      if (storedMeanwhile) {
        await releaseClaim(claimKey, claim.token);
        return storedMeanwhile;
      }
      return downloadAndStore(request, claim.token);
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
        return downloadAndStore(request, token);
      }
      // Another waiter took it over: wait for that one.
      polls = 0;
    }

    await asyncSleep(CLAIM_POLL_INTERVAL_MS);
  }
}

// Whether the media is stored somewhere this caller can serve it from. Any
// doubt answers null, which downloads it again: a duplicate download costs
// time, a webhook pointing at a file nobody can serve loses the media.
async function findStoredMedia(
  request: MediaRequest,
): Promise<StoredMedia | null> {
  const { messageId } = request;
  try {
    const owner = await redis.get(mediaOwnerKey(messageId));
    if (!owner) {
      return null;
    }
    // Same id, other bytes (or bytes stored before the hash was recorded).
    if (
      (await redis.get(mediaFingerprintKey(messageId))) !== request.fingerprint
    ) {
      return null;
    }

    if (owner === instanceId) {
      // A key outliving its file (a wiped media dir, a sweep that ran first)
      // would otherwise have every connection skip it and the media route
      // answer 404.
      return (await file(request.filePath).exists()) ? { local: true } : null;
    }

    // Only a worker behind the proxy can hand out a file stored on another
    // instance, and only while that instance is alive and still has it.
    if (request.needsLocalCopy || config.cluster.role !== "worker") {
      return null;
    }
    if (!(await isInstanceAlive(owner))) {
      return null;
    }
    if (config.media.cleanupEnabled) {
      // The owner key outlives the file by up to one sweep interval, so
      // once it is that close to expiring the sweep may have taken the file.
      const remainingMs = await redis.pTTL(mediaOwnerKey(messageId));
      if (remainingMs >= 0 && remainingMs <= config.media.cleanupIntervalMs) {
        return null;
      }
    }
    return { local: false };
  } catch (error) {
    logger.warn(
      "Failed to check stored media %s: %s",
      messageId,
      errorToString(error),
    );
    return null;
  }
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
  claimToken: string | null,
): Promise<StoredMedia> {
  const { messageId, filePath, mediaMessage, mediaType } = request;
  try {
    const stream = await downloadContentFromMessage(mediaMessage, mediaType);
    let fileBuffer = await streamToBuffer(stream);

    if (mediaType === "audio") {
      fileBuffer = await preprocessAudio(fileBuffer, "ogg-low");
    }

    await file(filePath).write(fileBuffer);

    // The file lives on this instance's local disk; record who has it so
    // a proxy can route GET /media/:messageId here. With cleanup enabled
    // the TTL covers the disk window padded by one sweep interval — a
    // file only leaves the disk when the NEXT cleanup pass runs, so the
    // routing key must outlive maxAgeHours by up to that long. With
    // cleanup disabled the file is retained indefinitely, so the routing
    // key must persist too. The fingerprint is written first and with the
    // same lifetime, so a connection that sees the owner sees its hash.
    const expiration = config.media.cleanupEnabled
      ? {
          expiration: {
            type: "EX" as const,
            value:
              config.media.maxAgeHours * 3600 +
              Math.ceil(config.media.cleanupIntervalMs / 1000),
          },
        }
      : undefined;
    try {
      if (request.fingerprint) {
        await redis.set(
          mediaFingerprintKey(messageId),
          request.fingerprint,
          expiration,
        );
      } else {
        await redis.del(mediaFingerprintKey(messageId));
      }
      await redis.set(mediaOwnerKey(messageId), instanceId, expiration);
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

    return { local: true, buffer: fileBuffer };
  } finally {
    // The owner key, written above, is what the waiting connections read;
    // the claim only has to last until then. On failure, releasing it lets
    // the next connection that polls take the download over.
    if (claimToken) {
      const claimKey = mediaClaimKey(`${messageId}:${request.fingerprint}`);
      await releaseClaim(claimKey, claimToken);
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
