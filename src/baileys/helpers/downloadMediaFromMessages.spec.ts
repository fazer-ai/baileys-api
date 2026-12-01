import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type mock,
} from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, unlink, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { downloadContentFromMessage } from "@whiskeysockets/baileys";
import { file } from "bun";
import { instanceId } from "@/cluster/identity";
import { mediaOwnerKey, mediaRecordKey } from "@/cluster/keys";
import config from "@/config";
import redis from "@/lib/redis";
import { downloadMediaFromMessages } from "./downloadMediaFromMessages";
import { preprocessAudio } from "./preprocessAudio";

const mockDownloadContent = downloadContentFromMessage as ReturnType<
  typeof mock
>;
const mockPreprocessAudio = preprocessAudio as ReturnType<typeof mock>;

describe("downloadMediaFromMessages", () => {
  beforeEach(() => {
    mockDownloadContent.mockClear();
    if (typeof mockPreprocessAudio.mockClear === "function") {
      mockPreprocessAudio.mockClear();
    }
  });

  it("returns null if messages array is empty", async () => {
    const result = await downloadMediaFromMessages([]);
    expect(result).toBeNull();
  });

  it("returns null for messages without media", async () => {
    const result = await downloadMediaFromMessages([
      {
        key: { id: "msg-1" },
        message: { conversation: "just text" },
      } as any,
    ]);
    expect(result).toBeNull();
  });

  it("skips messages without key.id", async () => {
    const result = await downloadMediaFromMessages([
      {
        key: {},
        message: { imageMessage: { url: "https://example.com/img" } },
      } as any,
    ]);
    expect(result).toBeNull();
  });

  it("skips messages without message object", async () => {
    const result = await downloadMediaFromMessages([
      {
        key: { id: "msg-1" },
        message: null,
      } as any,
    ]);
    expect(result).toBeNull();
  });

  it("downloads image media and saves to file", async () => {
    const messages = [
      {
        key: { id: "msg-img" },
        message: { imageMessage: { url: "https://example.com/img" } },
      },
    ] as any;

    const result = await downloadMediaFromMessages(messages);
    expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
    // Without includeMedia, media map isn't populated so returns null
    expect(result).toBeNull();
  });

  it("returns base64 data when includeMedia is true", async () => {
    const messages = [
      {
        key: { id: "msg-img" },
        message: { imageMessage: { url: "https://example.com/img" } },
      },
    ] as any;

    const result = await downloadMediaFromMessages(messages, {
      includeMedia: true,
    });
    expect(result).not.toBeNull();
    expect(result?.["msg-img"]).toBeDefined();
    // Should be base64 of the concatenated chunks
    expect(typeof result?.["msg-img"]).toBe("string");
  });

  it("preprocesses audio messages", async () => {
    const messages = [
      {
        key: { id: "msg-audio" },
        message: {
          audioMessage: {
            url: "https://example.com/audio",
            mimetype: "audio/mp3",
          },
        },
      },
    ] as any;

    await downloadMediaFromMessages(messages);
    expect(preprocessAudio).toHaveBeenCalled();
    // Mimetype should be updated
    expect(messages[0].message.audioMessage.mimetype).toBe(
      "audio/ogg; codecs=opus",
    );
  });

  it("handles download errors gracefully", async () => {
    mockDownloadContent.mockRejectedValueOnce(new Error("download failed"));

    const messages = [
      {
        key: { id: "msg-err" },
        message: { imageMessage: { url: "https://example.com/img" } },
      },
    ] as any;

    // Should not throw
    const result = await downloadMediaFromMessages(messages);
    expect(result).toBeNull();
  });

  it("downloads video media", async () => {
    const messages = [
      {
        key: { id: "msg-vid" },
        message: { videoMessage: { url: "https://example.com/vid" } },
      },
    ] as any;

    await downloadMediaFromMessages(messages);
    expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
  });

  it("downloads document media", async () => {
    const messages = [
      {
        key: { id: "msg-doc" },
        message: { documentMessage: { url: "https://example.com/doc" } },
      },
    ] as any;

    await downloadMediaFromMessages(messages);
    expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
  });

  it("downloads sticker media", async () => {
    const messages = [
      {
        key: { id: "msg-sticker" },
        message: { stickerMessage: { url: "https://example.com/sticker" } },
      },
    ] as any;

    await downloadMediaFromMessages(messages);
    expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
  });

  it("extracts document from documentWithCaptionMessage", async () => {
    const messages = [
      {
        key: { id: "msg-doc-caption" },
        message: {
          documentWithCaptionMessage: {
            message: {
              documentMessage: { url: "https://example.com/doc" },
            },
          },
        },
      },
    ] as any;

    await downloadMediaFromMessages(messages);
    expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
  });

  it("extracts media from an album child message", async () => {
    const messages = [
      {
        key: { id: "msg-album-child" },
        message: {
          associatedChildMessage: {
            message: {
              imageMessage: { url: "https://example.com/album-1.jpg" },
            },
          },
        },
      },
    ] as any;

    await downloadMediaFromMessages(messages);
    expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
    expect(downloadContentFromMessage).toHaveBeenCalledWith(
      expect.objectContaining({ url: "https://example.com/album-1.jpg" }),
      "image",
    );
  });

  it("extracts media from a lottie sticker message", async () => {
    const messages = [
      {
        key: { id: "msg-lottie" },
        message: {
          lottieStickerMessage: {
            message: {
              stickerMessage: { url: "https://example.com/sticker.was" },
            },
          },
        },
      },
    ] as any;

    await downloadMediaFromMessages(messages);
    expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
    expect(downloadContentFromMessage).toHaveBeenCalledWith(
      expect.objectContaining({ url: "https://example.com/sticker.was" }),
      "sticker",
    );
  });

  it("preprocesses wrapped (ephemeral) audio and updates the inner mimetype", async () => {
    const messages = [
      {
        key: { id: "msg-ephemeral-audio" },
        message: {
          ephemeralMessage: {
            message: {
              audioMessage: {
                url: "https://example.com/audio",
                mimetype: "audio/mp3",
              },
            },
          },
        },
      },
    ] as any;

    await downloadMediaFromMessages(messages);
    expect(preprocessAudio).toHaveBeenCalled();
    expect(
      messages[0].message.ephemeralMessage.message.audioMessage.mimetype,
    ).toBe("audio/ogg; codecs=opus");
  });

  it("extracts media from a template message header", async () => {
    const messages = [
      {
        key: { id: "msg-tpl-doc" },
        message: {
          templateMessage: {
            hydratedTemplate: {
              hydratedContentText: "Your invoice",
              documentMessage: { url: "https://example.com/invoice.pdf" },
            },
          },
        },
      },
    ] as any;

    await downloadMediaFromMessages(messages);
    expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
    expect(downloadContentFromMessage).toHaveBeenCalledWith(
      expect.objectContaining({ url: "https://example.com/invoice.pdf" }),
      "document",
    );
  });

  it("extracts media from an interactive message header", async () => {
    const messages = [
      {
        key: { id: "msg-interactive-img" },
        message: {
          interactiveMessage: {
            header: { imageMessage: { url: "https://example.com/img" } },
          },
        },
      },
    ] as any;

    await downloadMediaFromMessages(messages);
    expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
    expect(downloadContentFromMessage).toHaveBeenCalledWith(
      expect.objectContaining({ url: "https://example.com/img" }),
      "image",
    );
  });

  it("extracts media from a buttons message header", async () => {
    const messages = [
      {
        key: { id: "msg-buttons-vid" },
        message: {
          buttonsMessage: {
            contentText: "Choose",
            videoMessage: { url: "https://example.com/vid" },
          },
        },
      },
    ] as any;

    await downloadMediaFromMessages(messages);
    expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
    expect(downloadContentFromMessage).toHaveBeenCalledWith(
      expect.objectContaining({ url: "https://example.com/vid" }),
      "video",
    );
  });

  it("extracts media from an interactive template header (nested WABA shape)", async () => {
    const messages = [
      {
        key: { id: "msg-interactive-tpl-vid" },
        message: {
          templateMessage: {
            interactiveMessageTemplate: {
              header: { videoMessage: { url: "https://example.com/vid.enc" } },
            },
          },
        },
      },
    ] as any;

    await downloadMediaFromMessages(messages);
    expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
    expect(downloadContentFromMessage).toHaveBeenCalledWith(
      expect.objectContaining({ url: "https://example.com/vid.enc" }),
      "video",
    );
  });

  it("prefers later header media when earlier header has no media", async () => {
    const messages = [
      {
        key: { id: "msg-mixed-header" },
        message: {
          templateMessage: {
            // Earlier container is present but carries no media...
            hydratedFourRowTemplate: { hydratedContentText: "no media here" },
            // ...while a later container does.
            interactiveMessageTemplate: {
              header: {
                imageMessage: { url: "https://example.com/later.jpg" },
              },
            },
          },
        },
      },
    ] as any;

    await downloadMediaFromMessages(messages);
    expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
    expect(downloadContentFromMessage).toHaveBeenCalledWith(
      expect.objectContaining({ url: "https://example.com/later.jpg" }),
      "image",
    );
  });

  it("returns null for a text-only template message", async () => {
    const result = await downloadMediaFromMessages([
      {
        key: { id: "msg-tpl-text" },
        message: {
          templateMessage: {
            hydratedTemplate: { hydratedContentText: "no media here" },
          },
        },
      } as any,
    ]);
    expect(result).toBeNull();
    expect(downloadContentFromMessage).not.toHaveBeenCalled();
  });

  it("processes multiple messages concurrently in chunks", async () => {
    // Create 5 messages to test chunking (CONCURRENCY = 3)
    const messages = Array.from({ length: 5 }, (_, i) => ({
      key: { id: `msg-${i}` },
      message: { imageMessage: { url: `https://example.com/img-${i}` } },
    })) as any;

    await downloadMediaFromMessages(messages);
    expect(downloadContentFromMessage).toHaveBeenCalledTimes(5);
  });

  describe("one download per message id across the connections of a process", () => {
    // These specs write files under fixed ids: keep them out of the
    // checkout's own media/ directory.
    const realCwd = process.cwd();
    let tempDir = "";
    beforeAll(async () => {
      tempDir = await mkdtemp(path.join(os.tmpdir(), "media-dedupe-"));
      await mkdir(path.join(tempDir, "media"));
      process.chdir(tempDir);
    });
    afterAll(async () => {
      process.chdir(realCwd);
      await rm(tempDir, { recursive: true, force: true });
    });

    const stringData = (redis as any).__stringData as Map<string, string>;
    const expirations = (redis as any).__expirations as Map<
      string,
      { type: string; value: number }
    >;
    // What the preload's downloadContentFromMessage yields, and its hash as
    // WhatsApp would put it in fileSha256.
    const DOWNLOADED = Buffer.from("chunk1chunk2");
    const FILE_SHA256 = createHash("sha256")
      .update(DOWNLOADED)
      .digest("base64");
    const MEDIA_KEY = Buffer.from("media-key-of-the-attachment");
    const identityOf = (fileSha256: string, mediaKey = MEDIA_KEY) =>
      `${fileSha256}.${createHash("sha256").update(mediaKey).digest("base64")}`;
    const FINGERPRINT = identityOf(FILE_SHA256);
    const hexOf = (bytes: string | Buffer) =>
      createHash("sha256").update(bytes).digest("hex");
    const mediaPath = (id: string) => path.resolve(process.cwd(), "media", id);
    const groupImage = (
      id: string,
      fileSha256 = FILE_SHA256,
      mediaKey: Buffer | null = MEDIA_KEY,
    ) =>
      [
        {
          key: { id },
          message: {
            imageMessage: {
              url: `https://example.com/${id}`,
              fileSha256: Buffer.from(fileSha256, "base64"),
              ...(mediaKey ? { mediaKey } : {}),
            },
          },
        },
      ] as any;
    const storedOn = (
      id: string,
      owner: string,
      overrides: Partial<{
        storedSha256: string;
        mediaType: string;
        fingerprint: string;
      }> = {},
    ) => {
      stringData.set(mediaOwnerKey(id), owner);
      stringData.set(
        mediaRecordKey(owner, id),
        JSON.stringify({
          fingerprint: FINGERPRINT,
          mediaType: "image",
          storedSha256: hexOf(DOWNLOADED),
          ...overrides,
        }),
      );
    };
    const storedHere = async (id: string, bytes = "stored-bytes") => {
      await file(mediaPath(id)).write(bytes);
      storedOn(id, instanceId, { storedSha256: hexOf(bytes) });
    };
    const asWorker = async (body: () => Promise<unknown>) => {
      const role = config.cluster.role;
      config.cluster.role = "worker";
      try {
        await body();
      } finally {
        config.cluster.role = role;
      }
    };

    it("downloads once when two connections receive the same message at the same time", async () => {
      await unlink(mediaPath("DEDUPE1")).catch(() => {});

      const [first, second] = await Promise.all([
        downloadMediaFromMessages(groupImage("DEDUPE1"), {
          includeMedia: true,
        }),
        downloadMediaFromMessages(groupImage("DEDUPE1"), {
          includeMedia: true,
        }),
      ]);

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
      expect(first?.DEDUPE1).toBe(DOWNLOADED.toString("base64"));
      expect(second?.DEDUPE1).toBe(first?.DEDUPE1);
      expect(await file(mediaPath("DEDUPE1")).exists()).toBe(true);
      expect(stringData.get(mediaOwnerKey("DEDUPE1"))).toBe(instanceId);
    });

    it("shares one download between connections with and without inline media", async () => {
      const [inline, plain] = await Promise.all([
        downloadMediaFromMessages(groupImage("DEDUPE32"), {
          includeMedia: true,
        }),
        downloadMediaFromMessages(groupImage("DEDUPE32")),
      ]);

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
      expect(inline?.DEDUPE32).toBe(DOWNLOADED.toString("base64"));
      expect(plain).toBeNull();
    });

    it("reuses the file it already stored for a connection that arrives later", async () => {
      await downloadMediaFromMessages(groupImage("DEDUPE44"));
      const late = await downloadMediaFromMessages(groupImage("DEDUPE44"), {
        includeMedia: true,
      });

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
      expect(late?.DEDUPE44).toBe(DOWNLOADED.toString("base64"));
    });

    it("does not share media between messages that reuse an id with other bytes", async () => {
      await Promise.all([
        downloadMediaFromMessages(groupImage("DEDUPE2", "c2hhLWE=")),
        downloadMediaFromMessages(groupImage("DEDUPE2", "c2hhLWI=")),
      ]);

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(2);
    });

    it("does not share a download between the same bytes sent as different media types", async () => {
      const asDocument = [
        {
          key: { id: "DEDUPE28" },
          message: {
            documentMessage: {
              url: "https://example.com/DEDUPE28",
              fileSha256: Buffer.from(FILE_SHA256, "base64"),
              mediaKey: MEDIA_KEY,
            },
          },
        },
      ] as any;

      await Promise.all([
        downloadMediaFromMessages(groupImage("DEDUPE28")),
        downloadMediaFromMessages(asDocument),
      ]);

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(2);
    });

    it("skips the download when this instance already stored the same media", async () => {
      await storedHere("DEDUPE3");

      const result = await downloadMediaFromMessages(groupImage("DEDUPE3"), {
        includeMedia: true,
      });

      expect(downloadContentFromMessage).not.toHaveBeenCalled();
      expect(result?.DEDUPE3).toBe(
        Buffer.from("stored-bytes").toString("base64"),
      );
    });

    it("downloads again when the record under the id is for another hash", async () => {
      await storedHere("DEDUPE4");
      storedOn("DEDUPE4", instanceId, {
        fingerprint: identityOf("b3RoZXI="),
        storedSha256: hexOf("stored-bytes"),
      });

      await downloadMediaFromMessages(groupImage("DEDUPE4"));

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
      expect(
        JSON.parse(
          stringData.get(mediaRecordKey(instanceId, "DEDUPE4")) as string,
        ).fingerprint,
      ).toBe(FINGERPRINT);
    });

    it("downloads again when the record is for the same hash but another media type", async () => {
      await storedHere("DEDUPE5");
      storedOn("DEDUPE5", instanceId, {
        mediaType: "document",
        storedSha256: hexOf("stored-bytes"),
      });

      await downloadMediaFromMessages(groupImage("DEDUPE5"));

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
    });

    it("downloads again when the owner key points here but the file is gone", async () => {
      await unlink(mediaPath("DEDUPE6")).catch(() => {});
      storedOn("DEDUPE6", instanceId);

      await downloadMediaFromMessages(groupImage("DEDUPE6"));

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
    });

    it("downloads again when the file on disk is no longer the one the record names", async () => {
      await storedHere("DEDUPE7");
      // Rewritten by another message under the same id while Redis was
      // out of reach, so the record still names the old bytes.
      await file(mediaPath("DEDUPE7")).write("other-bytes");

      const result = await downloadMediaFromMessages(groupImage("DEDUPE7"), {
        includeMedia: true,
      });

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
      expect(result?.DEDUPE7).toBe(DOWNLOADED.toString("base64"));
    });

    it("reuses its own file after another worker took the route, and takes the route back", async () => {
      await storedHere("DEDUPE8");
      stringData.set(mediaOwnerKey("DEDUPE8"), "other-instance");

      await downloadMediaFromMessages(groupImage("DEDUPE8"));

      expect(downloadContentFromMessage).not.toHaveBeenCalled();
      expect(stringData.get(mediaOwnerKey("DEDUPE8"))).toBe(instanceId);
    });

    it("never reuses a file stored by another worker", async () => {
      await file(mediaPath("DEDUPE11")).write("chunk1chunk2");
      storedOn("DEDUPE11", "other-instance");

      await asWorker(() => downloadMediaFromMessages(groupImage("DEDUPE11")));

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
      expect(stringData.get(mediaOwnerKey("DEDUPE11"))).toBe(instanceId);
    });

    it("does not hand a stored file to a message with another media key", async () => {
      await storedHere("DEDUPE29");

      await downloadMediaFromMessages(
        groupImage("DEDUPE29", FILE_SHA256, Buffer.from("another-media-key")),
      );

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
    });

    it("never shares media whose message carries no media key", async () => {
      await storedHere("DEDUPE30");

      await Promise.all([
        downloadMediaFromMessages(groupImage("DEDUPE30", FILE_SHA256, null)),
        downloadMediaFromMessages(groupImage("DEDUPE30", FILE_SHA256, null)),
      ]);

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(2);
    });

    it("never shares media whose message carries no hash", async () => {
      const unhashed = (id: string) =>
        [
          {
            key: { id },
            message: {
              imageMessage: {
                url: `https://example.com/${id}`,
                mediaKey: MEDIA_KEY,
              },
            },
          },
        ] as any;

      await Promise.all([
        downloadMediaFromMessages(unhashed("DEDUPE10")),
        downloadMediaFromMessages(unhashed("DEDUPE10")),
      ]);

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(2);
      expect(stringData.has(mediaRecordKey(instanceId, "DEDUPE10"))).toBe(
        false,
      );
    });

    it("publishes no record for bytes that do not have the message's hash", async () => {
      await downloadMediaFromMessages(groupImage("DEDUPE9", "bm90LWl0"));

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
      expect(stringData.get(mediaOwnerKey("DEDUPE9"))).toBe(instanceId);
      expect(stringData.has(mediaRecordKey(instanceId, "DEDUPE9"))).toBe(false);
    });

    it("does not pass bytes that fail the hash check on to waiting connections", async () => {
      await Promise.all([
        downloadMediaFromMessages(groupImage("DEDUPE31", "bm90LWl0")),
        downloadMediaFromMessages(groupImage("DEDUPE31", "bm90LWl0")),
      ]);

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(2);
    });

    it("lets a waiting connection retry when the shared download fails", async () => {
      await unlink(mediaPath("DEDUPE25")).catch(() => {});
      mockDownloadContent.mockRejectedValueOnce(new Error("transient"));

      const [first, second] = await Promise.all([
        downloadMediaFromMessages(groupImage("DEDUPE25"), {
          includeMedia: true,
        }),
        downloadMediaFromMessages(groupImage("DEDUPE25"), {
          includeMedia: true,
        }),
      ]);

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(2);
      expect(first).toBeNull();
      expect(second?.DEDUPE25).toBeDefined();
    });

    it("stops waiting on a shared download that never settles", async () => {
      await unlink(mediaPath("DEDUPE26")).catch(() => {});
      mockDownloadContent.mockImplementationOnce(() => new Promise(() => {}));
      const realSetTimeout = globalThis.setTimeout;
      // The deadline is two minutes; fire it right away.
      globalThis.setTimeout = ((callback: () => void, ms?: number) =>
        realSetTimeout(callback, ms === 120_000 ? 1 : ms)) as any;

      let second: Record<string, string> | null = null;
      try {
        void downloadMediaFromMessages(groupImage("DEDUPE26"));
        await Promise.resolve();
        second = await downloadMediaFromMessages(groupImage("DEDUPE26"), {
          includeMedia: true,
        });
      } finally {
        globalThis.setTimeout = realSetTimeout;
      }

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(2);
      expect(second?.DEDUPE26).toBe(DOWNLOADED.toString("base64"));
    });

    it("renews the file's retention when it is reused", async () => {
      await storedHere("DEDUPE33");
      const old = new Date(Date.now() - 60 * 60 * 1000);
      await utimes(mediaPath("DEDUPE33"), old, old);
      const cleanup = config.media.cleanupEnabled;
      config.media.cleanupEnabled = true;

      try {
        await downloadMediaFromMessages(groupImage("DEDUPE33"));
      } finally {
        config.media.cleanupEnabled = cleanup;
      }

      expect(downloadContentFromMessage).not.toHaveBeenCalled();
      const { mtimeMs } = await stat(mediaPath("DEDUPE33"));
      expect(Date.now() - mtimeMs).toBeLessThan(60_000);
      expect(expirations.get(mediaOwnerKey("DEDUPE33"))?.value).toBeGreaterThan(
        0,
      );
      expect(
        expirations.get(mediaRecordKey(instanceId, "DEDUPE33"))?.value,
      ).toBeGreaterThan(0);
    });

    it("treats a local file whose record changed before the renewal as a miss", async () => {
      await storedHere("DEDUPE37");
      const realEval = (redis.eval as any).getMockImplementation();
      (redis.eval as any).mockImplementation(
        async (script: string, opts: any) => {
          if (script.includes("media-record-renew")) {
            // Another message under the same id was stored here between
            // the read and the renewal.
            storedOn("DEDUPE37", instanceId, { storedSha256: hexOf("newer") });
          }
          return realEval(script, opts);
        },
      );

      try {
        await downloadMediaFromMessages(groupImage("DEDUPE37"));
      } finally {
        (redis.eval as any).mockImplementation(realEval);
      }

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
    });

    it("lets the last waiter try its own media after the shared attempts fail", async () => {
      mockDownloadContent
        .mockRejectedValueOnce(new Error("first url expired"))
        .mockRejectedValueOnce(new Error("second url expired"));

      const results = await Promise.all([
        downloadMediaFromMessages(groupImage("DEDUPE45"), {
          includeMedia: true,
        }),
        downloadMediaFromMessages(groupImage("DEDUPE45"), {
          includeMedia: true,
        }),
        downloadMediaFromMessages(groupImage("DEDUPE45"), {
          includeMedia: true,
        }),
      ]);

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(3);
      expect(results[2]?.DEDUPE45).toBe(DOWNLOADED.toString("base64"));
    });

    it("skips the stored-file lookup while Redis is not ready", async () => {
      await storedHere("DEDUPE46");
      const getCalls = (redis.get as any).mock.calls.length;
      (redis as any).isReady = false;

      try {
        await downloadMediaFromMessages(groupImage("DEDUPE46"));
      } finally {
        (redis as any).isReady = true;
      }

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
      expect((redis.get as any).mock.calls.length).toBe(getCalls);
    });

    it("persists the keys of a reused file when cleanup is disabled", async () => {
      await storedHere("DEDUPE38");
      expirations.set(mediaOwnerKey("DEDUPE38"), { type: "EX", value: 60 });
      expirations.set(mediaRecordKey(instanceId, "DEDUPE38"), {
        type: "EX",
        value: 60,
      });

      await downloadMediaFromMessages(groupImage("DEDUPE38"));

      expect(downloadContentFromMessage).not.toHaveBeenCalled();
      expect(expirations.has(mediaOwnerKey("DEDUPE38"))).toBe(false);
      expect(expirations.has(mediaRecordKey(instanceId, "DEDUPE38"))).toBe(
        false,
      );
    });

    it("writes the keys with a whole-second TTL when the age limit is fractional", async () => {
      const media = { ...config.media };
      config.media.cleanupEnabled = true;
      config.media.maxAgeHours = 0.002;

      try {
        await downloadMediaFromMessages(groupImage("DEDUPE39"));
      } finally {
        Object.assign(config.media, media);
      }

      const ttl = expirations.get(mediaOwnerKey("DEDUPE39"))?.value as number;
      expect(Number.isInteger(ttl)).toBe(true);
      expect(ttl).toBe(Math.ceil(7.2 + media.cleanupIntervalMs / 1000));
      expect(
        expirations.get(mediaRecordKey(instanceId, "DEDUPE39"))?.value,
      ).toBe(ttl);
    });

    it("rewrites the audio mimetype on the connection that did not download", async () => {
      await file(mediaPath("DEDUPE27")).write("ogg");
      stringData.set(mediaOwnerKey("DEDUPE27"), instanceId);
      stringData.set(
        mediaRecordKey(instanceId, "DEDUPE27"),
        JSON.stringify({
          owner: instanceId,
          fingerprint: FINGERPRINT,
          mediaType: "audio",
          storedSha256: hexOf("ogg"),
        }),
      );
      const messages = [
        {
          key: { id: "DEDUPE27" },
          message: {
            audioMessage: {
              url: "https://example.com/a",
              mimetype: "audio/mp4",
              fileSha256: Buffer.from(FILE_SHA256, "base64"),
              mediaKey: MEDIA_KEY,
            },
          },
        },
      ] as any;

      await downloadMediaFromMessages(messages);

      expect(downloadContentFromMessage).not.toHaveBeenCalled();
      expect(messages[0].message.audioMessage.mimetype).toBe(
        "audio/ogg; codecs=opus",
      );
    });
  });
});
