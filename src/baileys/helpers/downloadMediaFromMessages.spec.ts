import { beforeEach, describe, expect, it, type mock } from "bun:test";
import { createHash } from "node:crypto";
import { stat, unlink, utimes } from "node:fs/promises";
import path from "node:path";
import { downloadContentFromMessage } from "@whiskeysockets/baileys";
import { file } from "bun";
import { instanceId } from "@/cluster/identity";
import { startedAt } from "@/cluster/instanceRegistry";
import {
  clusterKeys,
  mediaClaimKey,
  mediaOwnerKey,
  mediaRecordKey,
} from "@/cluster/keys";
import config from "@/config";
import { asyncSleep } from "@/helpers/asyncSleep";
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
    (asyncSleep as ReturnType<typeof mock>).mockClear();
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

  describe("one download per message id across connections", () => {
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
    const OTHER_STARTED_AT = 1_700_000_000_000;
    const mediaPath = (id: string) => path.resolve(process.cwd(), "media", id);
    const claimOf = (id: string, scope = "any") =>
      mediaClaimKey(`${id}:${FINGERPRINT}:image:${scope}`);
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
        storedAt: number;
        mediaType: string;
        fingerprint: string;
        owner: string;
        ownerStartedAt: number;
      }> = {},
    ) => {
      stringData.set(mediaOwnerKey(id), owner);
      stringData.set(
        mediaRecordKey(id),
        JSON.stringify({
          owner,
          ownerStartedAt: owner === instanceId ? startedAt : OTHER_STARTED_AT,
          fingerprint: FINGERPRINT,
          mediaType: "image",
          storedSha256: hexOf(DOWNLOADED),
          storedAt: Date.now(),
          ...overrides,
        }),
      );
    };
    const storedHere = async (id: string, bytes = "stored-bytes") => {
      await file(mediaPath(id)).write(bytes);
      storedOn(id, instanceId, { storedSha256: hexOf(bytes) });
    };
    const liveInstance = (id: string, started = OTHER_STARTED_AT) =>
      stringData.set(
        clusterKeys.instance(id),
        JSON.stringify({ instanceId: id, startedAt: started }),
      );
    // Runs `body` with redis.get answering through `spy` first.
    const withGetSpy = async (
      spy: (key: string) => void,
      body: () => Promise<unknown>,
    ) => {
      const realGet = (redis.get as any).getMockImplementation();
      const realMulti = (redis.multi as any).getMockImplementation();
      (redis.get as any).mockImplementation(async (key: string) => {
        spy(key);
        return realGet(key);
      });
      (redis.multi as any).mockImplementation(() => {
        const chain = realMulti();
        const realChainGet = chain.get;
        chain.get = (key: string) => {
          spy(key);
          return realChainGet(key);
        };
        return chain;
      });
      try {
        await body();
      } finally {
        (redis.get as any).mockImplementation(realGet);
        (redis.multi as any).mockImplementation(realMulti);
      }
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
      // The second connection of this process shares the first one's
      // download instead of polling Redis for it.
      expect(asyncSleep).not.toHaveBeenCalled();
      expect(first?.DEDUPE1).toBe(DOWNLOADED.toString("base64"));
      expect(second?.DEDUPE1).toBe(first?.DEDUPE1);
      expect(await file(mediaPath("DEDUPE1")).exists()).toBe(true);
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
        JSON.parse(stringData.get(mediaRecordKey("DEDUPE4")) as string)
          .fingerprint,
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

    it("does not trust a record that names another owner than the owner key", async () => {
      storedOn("DEDUPE8", "other-instance");
      stringData.set(mediaOwnerKey("DEDUPE8"), "third-instance");
      liveInstance("other-instance");
      liveInstance("third-instance");

      await asWorker(() => downloadMediaFromMessages(groupImage("DEDUPE8")));

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
    });

    it("publishes no record for bytes that do not have the message's hash", async () => {
      await downloadMediaFromMessages(groupImage("DEDUPE9", "bm90LWl0"));

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
      expect(stringData.get(mediaOwnerKey("DEDUPE9"))).toBe(instanceId);
      expect(stringData.has(mediaRecordKey("DEDUPE9"))).toBe(false);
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

    it("does not pass bytes that fail the hash check on to waiting connections", async () => {
      await Promise.all([
        downloadMediaFromMessages(groupImage("DEDUPE31", "bm90LWl0")),
        downloadMediaFromMessages(groupImage("DEDUPE31", "bm90LWl0")),
      ]);

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(2);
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
        expirations.get(mediaRecordKey("DEDUPE33"))?.value,
      ).toBeGreaterThan(0);
    });

    it("never shares media whose message carries no hash", async () => {
      const unhashed = (id: string) =>
        [
          {
            key: { id },
            message: { imageMessage: { url: `https://example.com/${id}` } },
          },
        ] as any;

      await Promise.all([
        downloadMediaFromMessages(unhashed("DEDUPE10")),
        downloadMediaFromMessages(unhashed("DEDUPE10")),
      ]);

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(2);
      expect(stringData.has(mediaRecordKey("DEDUPE10"))).toBe(false);
    });

    describe("a file stored on another instance", () => {
      // The other worker holds the claim and publishes its record while this
      // connection waits, on the `nth` read of the owner key.
      const publishedWhileWaiting = (
        id: string,
        owner = "other-instance",
        nth = 2,
      ) => {
        stringData.set(claimOf(id), `${owner}#x#1`);
        let reads = 0;
        return (key: string) => {
          if (key === mediaOwnerKey(id)) {
            reads += 1;
            if (reads === nth) {
              storedOn(id, owner);
            }
          }
        };
      };

      it("is reused by a worker that watched the live owner publish it", async () => {
        liveInstance("other-instance");

        await asWorker(() =>
          withGetSpy(publishedWhileWaiting("DEDUPE11"), () =>
            downloadMediaFromMessages(groupImage("DEDUPE11")),
          ),
        );

        expect(downloadContentFromMessage).not.toHaveBeenCalled();
      });

      it("is downloaded again when it was stored before this connection started waiting", async () => {
        storedOn("DEDUPE13", "other-instance", { storedAt: Date.now() - 1 });
        liveInstance("other-instance");

        await asWorker(() => downloadMediaFromMessages(groupImage("DEDUPE13")));

        expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
      });

      it("is downloaded again when the record was there on the first lookup, whatever its clock says", async () => {
        // The owner's clock runs ahead of this worker's.
        storedOn("DEDUPE40", "other-instance", {
          storedAt: Date.now() + 60_000,
        });
        liveInstance("other-instance");

        await asWorker(() => downloadMediaFromMessages(groupImage("DEDUPE40")));

        expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
      });

      it("is downloaded again when that instance is gone", async () => {
        await asWorker(() =>
          withGetSpy(publishedWhileWaiting("DEDUPE12", "dead-instance"), () =>
            downloadMediaFromMessages(groupImage("DEDUPE12")),
          ),
        );

        expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
        expect(stringData.get(mediaOwnerKey("DEDUPE12"))).toBe(instanceId);
      });

      it("is downloaded here by an inline caller that joined a lookup ending on that copy", async () => {
        liveInstance("other-instance");

        let inline: Record<string, string> | null = null;
        await asWorker(() =>
          withGetSpy(publishedWhileWaiting("DEDUPE36"), async () => {
            [, inline] = await Promise.all([
              downloadMediaFromMessages(groupImage("DEDUPE36")),
              downloadMediaFromMessages(groupImage("DEDUPE36"), {
                includeMedia: true,
              }),
            ]);
          }),
        );

        expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
        expect((inline as Record<string, string> | null)?.DEDUPE36).toBe(
          DOWNLOADED.toString("base64"),
        );
      });

      it("is downloaded again when that instance restarted since it stored the file", async () => {
        liveInstance("other-instance", OTHER_STARTED_AT + 1);

        await asWorker(() =>
          withGetSpy(publishedWhileWaiting("DEDUPE34"), () =>
            downloadMediaFromMessages(groupImage("DEDUPE34")),
          ),
        );

        expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
      });

      it("is downloaded again in standalone mode, which has no proxy to reach it", async () => {
        liveInstance("other-instance");

        await withGetSpy(publishedWhileWaiting("DEDUPE14"), () =>
          downloadMediaFromMessages(groupImage("DEDUPE14")),
        );

        expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
      });

      it("is downloaded here when the caller wants the bytes inline", async () => {
        liveInstance("other-instance");

        let result: Record<string, string> | null = null;
        await asWorker(() =>
          withGetSpy(publishedWhileWaiting("DEDUPE15"), async () => {
            result = await downloadMediaFromMessages(groupImage("DEDUPE15"), {
              includeMedia: true,
            });
          }),
        );

        expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
        expect((result as Record<string, string> | null)?.DEDUPE15).toBe(
          DOWNLOADED.toString("base64"),
        );
      });
    });

    it("removes the record before rewriting the file it names", async () => {
      await storedHere("DEDUPE41");
      stringData.set(
        mediaRecordKey("DEDUPE41"),
        JSON.stringify({
          owner: instanceId,
          ownerStartedAt: startedAt,
          fingerprint: identityOf("b3RoZXI="),
          mediaType: "image",
          storedSha256: hexOf("stored-bytes"),
          storedAt: Date.now(),
        }),
      );
      const order: string[] = [];
      const realDel = (redis.del as any).getMockImplementation();
      const realMulti = (redis.multi as any).getMockImplementation();
      (redis.del as any).mockImplementation(async (key: string) => {
        if (key === mediaRecordKey("DEDUPE41")) {
          order.push(
            `del while file is ${await file(mediaPath("DEDUPE41")).text()}`,
          );
        }
        return realDel(key);
      });
      (redis.multi as any).mockImplementation(() => {
        const chain = realMulti();
        const realExec = chain.exec;
        chain.exec = async () => {
          order.push("publish");
          return realExec();
        };
        return chain;
      });

      try {
        await downloadMediaFromMessages(groupImage("DEDUPE41"));
      } finally {
        (redis.del as any).mockImplementation(realDel);
        (redis.multi as any).mockImplementation(realMulti);
      }

      expect(order).toContain("del while file is stored-bytes");
      expect(order.indexOf("del while file is stored-bytes")).toBeLessThan(
        order.lastIndexOf("publish"),
      );
    });

    it("leaves the file alone on a worker that cannot remove the record", async () => {
      await file(mediaPath("DEDUPE42")).write("old-bytes");
      const realDel = (redis.del as any).getMockImplementation();
      (redis.del as any).mockImplementation(async (key: string) => {
        if (key === mediaRecordKey("DEDUPE42")) {
          throw new Error("redis down");
        }
        return realDel(key);
      });

      let result: Record<string, string> | null = null;
      try {
        await asWorker(async () => {
          result = await downloadMediaFromMessages(groupImage("DEDUPE42"), {
            includeMedia: true,
          });
        });
      } finally {
        (redis.del as any).mockImplementation(realDel);
      }

      expect(result).toBeNull();
      expect(await file(mediaPath("DEDUPE42")).text()).toBe("old-bytes");
    });

    it("still writes the file in standalone when the record cannot be removed", async () => {
      await file(mediaPath("DEDUPE43")).write("old-bytes");
      const realDel = (redis.del as any).getMockImplementation();
      (redis.del as any).mockImplementation(async (key: string) => {
        if (key === mediaRecordKey("DEDUPE43")) {
          throw new Error("redis down");
        }
        return realDel(key);
      });

      try {
        await downloadMediaFromMessages(groupImage("DEDUPE43"));
      } finally {
        (redis.del as any).mockImplementation(realDel);
      }

      expect(await file(mediaPath("DEDUPE43")).text()).toBe("chunk1chunk2");
    });

    it("treats a local file whose route changed before the renewal as a miss", async () => {
      await storedHere("DEDUPE37");
      const realEval = (redis.eval as any).getMockImplementation();
      (redis.eval as any).mockImplementation(
        async (script: string, opts: any) => {
          if (script.includes("media-record-renew")) {
            // Another worker replaced the route between the read and here.
            stringData.set(mediaOwnerKey("DEDUPE37"), "other-instance");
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

    it("persists the keys of a reused file when cleanup is disabled", async () => {
      await storedHere("DEDUPE38");
      expirations.set(mediaOwnerKey("DEDUPE38"), { type: "EX", value: 60 });
      expirations.set(mediaRecordKey("DEDUPE38"), { type: "EX", value: 60 });

      await downloadMediaFromMessages(groupImage("DEDUPE38"));

      expect(downloadContentFromMessage).not.toHaveBeenCalled();
      expect(expirations.has(mediaOwnerKey("DEDUPE38"))).toBe(false);
      expect(expirations.has(mediaRecordKey("DEDUPE38"))).toBe(false);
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
      expect(expirations.get(mediaRecordKey("DEDUPE39"))?.value).toBe(ttl);
    });

    it("does not wait on another worker's claim when it needs a local copy anyway", async () => {
      stringData.set(claimOf("DEDUPE16"), "other-instance#x#1");

      await asWorker(() =>
        downloadMediaFromMessages(groupImage("DEDUPE16"), {
          includeMedia: true,
        }),
      );

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
      expect(asyncSleep).not.toHaveBeenCalled();
    });

    it("waits for the connection holding the claim and does not download", async () => {
      stringData.set(claimOf("DEDUPE17"), "other-instance#x#1");
      liveInstance("other-instance");
      let reads = 0;

      await asWorker(() =>
        withGetSpy(
          (key) => {
            if (key === mediaOwnerKey("DEDUPE17")) {
              reads += 1;
              if (reads === 3) {
                storedOn("DEDUPE17", "other-instance");
              }
            }
          },
          () => downloadMediaFromMessages(groupImage("DEDUPE17")),
        ),
      );

      expect(downloadContentFromMessage).not.toHaveBeenCalled();
      expect(reads).toBeGreaterThanOrEqual(3);
    });

    it("takes over when the claim holder gives up without storing the file", async () => {
      await unlink(mediaPath("DEDUPE18")).catch(() => {});
      stringData.set(claimOf("DEDUPE18"), "other-instance#x#1");
      let reads = 0;

      await withGetSpy(
        (key) => {
          if (key === mediaOwnerKey("DEDUPE18")) {
            reads += 1;
            if (reads === 2) {
              stringData.delete(claimOf("DEDUPE18"));
            }
          }
        },
        () => downloadMediaFromMessages(groupImage("DEDUPE18")),
      );

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
      expect(stringData.get(mediaOwnerKey("DEDUPE18"))).toBe(instanceId);
    });

    it("does not download when the file lands between its check and its claim", async () => {
      let reads = 0;
      await file(mediaPath("DEDUPE19")).write("stored-bytes");

      await withGetSpy(
        (key) => {
          if (key === mediaOwnerKey("DEDUPE19")) {
            reads += 1;
            if (reads === 2) {
              storedOn("DEDUPE19", instanceId, {
                storedSha256: hexOf("stored-bytes"),
              });
            }
          }
        },
        () => downloadMediaFromMessages(groupImage("DEDUPE19")),
      );

      expect(downloadContentFromMessage).not.toHaveBeenCalled();
      expect(stringData.has(claimOf("DEDUPE19"))).toBe(false);
    });

    it("releases the claim when the download fails", async () => {
      mockDownloadContent.mockRejectedValueOnce(new Error("cdn down"));

      await downloadMediaFromMessages(groupImage("DEDUPE20"));

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
      expect(stringData.has(claimOf("DEDUPE20"))).toBe(false);
    });

    it("writes the claim with an expiry so a dead holder cannot block the file", async () => {
      await unlink(mediaPath("DEDUPE21")).catch(() => {});
      let claimExpiry: unknown;
      const realSet = (redis.set as any).getMockImplementation();
      (redis.set as any).mockImplementation(
        async (key: string, value: string, options?: any) => {
          const result = await realSet(key, value, options);
          if (key === claimOf("DEDUPE21")) {
            claimExpiry = expirations.get(key);
          }
          return result;
        },
      );

      try {
        await downloadMediaFromMessages(groupImage("DEDUPE21"));
      } finally {
        (redis.set as any).mockImplementation(realSet);
      }

      expect(claimExpiry).toEqual({ type: "EX", value: expect.any(Number) });
      expect((claimExpiry as { value: number }).value).toBeGreaterThan(0);
    });

    it("takes the claim over from a holder that kept it for the whole wait", async () => {
      await unlink(mediaPath("DEDUPE22")).catch(() => {});
      stringData.set(claimOf("DEDUPE22"), "other-instance#x#1");

      await downloadMediaFromMessages(groupImage("DEDUPE22"));

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
      expect(stringData.get(mediaOwnerKey("DEDUPE22"))).toBe(instanceId);
      // Taken over, then released after the download.
      expect(stringData.has(claimOf("DEDUPE22"))).toBe(false);
    });

    it("keeps waiting when another waiter took the stale claim over first", async () => {
      stringData.set(claimOf("DEDUPE23"), "other-instance#x#1");
      liveInstance("other-instance");
      const realEval = (redis.eval as any).getMockImplementation();
      (redis.eval as any).mockImplementation(
        async (script: string, opts: any) => {
          if (
            script.includes("steal-if-stale") &&
            opts.keys[0] === claimOf("DEDUPE23")
          ) {
            // Another waiter won the election, then stored the file.
            stringData.set(claimOf("DEDUPE23"), "third-instance#y#1");
            storedOn("DEDUPE23", "other-instance");
          }
          return realEval(script, opts);
        },
      );

      try {
        await asWorker(() => downloadMediaFromMessages(groupImage("DEDUPE23")));
      } finally {
        (redis.eval as any).mockImplementation(realEval);
      }

      expect(downloadContentFromMessage).not.toHaveBeenCalled();
    });

    it("does not release a claim another connection took after this one expired", async () => {
      await unlink(mediaPath("DEDUPE24")).catch(() => {});
      mockDownloadContent.mockImplementationOnce(async () => {
        // The claim outlived its TTL mid-download and another connection
        // took it over.
        stringData.set(claimOf("DEDUPE24"), "other-instance#x#2");
        async function* generate() {
          yield DOWNLOADED;
        }
        return generate();
      });

      await downloadMediaFromMessages(groupImage("DEDUPE24"));

      expect(stringData.get(claimOf("DEDUPE24"))).toBe("other-instance#x#2");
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
      // The deadline is the claim's lifetime; fire it right away.
      globalThis.setTimeout = ((callback: () => void, ms?: number) =>
        realSetTimeout(callback, ms === 120_000 ? 1 : ms)) as any;

      let second: Record<string, string> | null = null;
      try {
        void downloadMediaFromMessages(groupImage("DEDUPE26"));
        await Promise.resolve();
        second = await downloadMediaFromMessages(groupImage("DEDUPE26"), {
          includeMedia: false,
        });
      } finally {
        globalThis.setTimeout = realSetTimeout;
      }

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(2);
      expect(second).toBeNull();
      expect(stringData.get(mediaOwnerKey("DEDUPE26"))).toBe(instanceId);
    });

    it("rewrites the audio mimetype on the connection that did not download", async () => {
      await file(mediaPath("DEDUPE27")).write("ogg");
      stringData.set(mediaOwnerKey("DEDUPE27"), instanceId);
      stringData.set(
        mediaRecordKey("DEDUPE27"),
        JSON.stringify({
          owner: instanceId,
          ownerStartedAt: startedAt,
          fingerprint: FINGERPRINT,
          mediaType: "audio",
          storedSha256: hexOf("ogg"),
          storedAt: Date.now(),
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
