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
import { mediaClaimKey, mediaOwnerKey } from "@/cluster/keys";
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
// the owner key, for at most CLAIM_POLL_INTERVAL_MS * CLAIM_MAX_POLLS (90s),
// then it downloads the file itself rather than send its webhook with a media
// id that the media route would answer 404 for.
const CLAIM_POLL_INTERVAL_MS = 500;
const CLAIM_MAX_POLLS = 180;

// Where a message's media ended up: on this instance's disk, or on another
// instance's, which the proxy reaches through the owner key.
type StoredMedia = { local: boolean };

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
        const stored = await storeMediaOnce(
          key.id,
          filePath,
          mediaMessage,
          mediaType,
        );

        if (mediaType === "audio") {
          // The stored file is the preprocessed one whichever connection
          // downloaded it. Mutating the extracted node also updates the
          // webhook payload for wrapped audio (e.g. ephemeral), since it is
          // the same reference.
          mediaMessage.mimetype = "audio/ogg; codecs=opus";
        }

        // A file stored by another instance is served through the proxy and
        // never read here; it stays out of `extra` like a failed download.
        if (options?.includeMedia && stored.local) {
          const buffer = Buffer.from(await file(filePath).arrayBuffer());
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

function storeMediaOnce(
  messageId: string,
  filePath: string,
  mediaMessage: MediaMessage,
  mediaType: MediaType,
): Promise<StoredMedia> {
  const running = inFlight.get(messageId);
  if (running) {
    return running;
  }

  const work = resolveMedia(messageId, filePath, mediaMessage, mediaType);
  inFlight.set(messageId, work);
  work.then(
    () => inFlight.delete(messageId),
    () => inFlight.delete(messageId),
  );
  return work;
}

// Reuses the file when some instance already stored it, waits while another
// instance holds the claim, and downloads it otherwise.
async function resolveMedia(
  messageId: string,
  filePath: string,
  mediaMessage: MediaMessage,
  mediaType: MediaType,
): Promise<StoredMedia> {
  for (let poll = 0; ; poll += 1) {
    const stored = await findStoredMedia(messageId, filePath);
    if (stored) {
      return stored;
    }

    const claim = await claimDownload(messageId);
    if (claim.won) {
      return downloadAndStore(
        messageId,
        filePath,
        mediaMessage,
        mediaType,
        claim.token,
      );
    }

    if (poll >= CLAIM_MAX_POLLS) {
      logger.warn(
        "Media %s still claimed by %s after %dms; downloading it here",
        messageId,
        claim.holder,
        CLAIM_POLL_INTERVAL_MS * CLAIM_MAX_POLLS,
      );
      return downloadAndStore(
        messageId,
        filePath,
        mediaMessage,
        mediaType,
        null,
      );
    }

    await asyncSleep(CLAIM_POLL_INTERVAL_MS);
  }
}

async function findStoredMedia(
  messageId: string,
  filePath: string,
): Promise<StoredMedia | null> {
  let owner: string | null;
  try {
    owner = await redis.get(mediaOwnerKey(messageId));
  } catch (error) {
    logger.warn(
      "Failed to read media owner for %s: %s",
      messageId,
      errorToString(error),
    );
    return null;
  }

  if (!owner) {
    return null;
  }
  if (owner !== instanceId) {
    return { local: false };
  }
  // The owner key says the file is here, but a key outliving its file (a
  // wiped media dir, a cleanup that ran ahead of the TTL) would have every
  // connection skip it and the media route answer 404. Download it again.
  return (await file(filePath).exists()) ? { local: true } : null;
}

type Claim =
  | { won: true; token: string | null }
  | { won: false; holder: string | null };

async function claimDownload(messageId: string): Promise<Claim> {
  claimCounter += 1;
  const token = `${instanceId}#${incarnationId}#${claimCounter.toString(36)}`;
  try {
    const result = await redis.set(mediaClaimKey(messageId), token, {
      condition: "NX",
      expiration: { type: "EX", value: CLAIM_TTL_SECONDS },
    });
    if (result === "OK") {
      return { won: true, token };
    }
    return {
      won: false,
      holder: await redis.get(mediaClaimKey(messageId)),
    };
  } catch (error) {
    // Without Redis there is nobody to coordinate with: download as before
    // this claim existed rather than lose the media.
    logger.warn(
      "Failed to claim media %s, downloading without a claim: %s",
      messageId,
      errorToString(error),
    );
    return { won: true, token: null };
  }
}

// Deletes the claim only while it is still this attempt's. One that expired
// and was taken by another connection is that connection's to release.
async function releaseClaim(messageId: string, token: string) {
  try {
    if ((await redis.get(mediaClaimKey(messageId))) === token) {
      await redis.del(mediaClaimKey(messageId));
    }
  } catch (error) {
    logger.warn(
      "Failed to release media claim %s: %s",
      messageId,
      errorToString(error),
    );
  }
}

async function downloadAndStore(
  messageId: string,
  filePath: string,
  mediaMessage: MediaMessage,
  mediaType: MediaType,
  claimToken: string | null,
): Promise<StoredMedia> {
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
    // key must persist too.
    try {
      await redis.set(
        mediaOwnerKey(messageId),
        instanceId,
        config.media.cleanupEnabled
          ? {
              expiration: {
                type: "EX",
                value:
                  config.media.maxAgeHours * 3600 +
                  Math.ceil(config.media.cleanupIntervalMs / 1000),
              },
            }
          : undefined,
      );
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

    return { local: true };
  } finally {
    // The owner key, written above, is what the waiting connections read;
    // the claim only has to last until then. On failure, releasing it lets
    // the next connection that polls take the download over.
    if (claimToken) {
      await releaseClaim(messageId, claimToken);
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
