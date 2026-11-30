import { beforeEach, describe, expect, it, type mock } from "bun:test";
import { unlink } from "node:fs/promises";
import path from "node:path";
import { downloadContentFromMessage } from "@whiskeysockets/baileys";
import { file } from "bun";
import { instanceId } from "@/cluster/identity";
import { mediaClaimKey, mediaOwnerKey } from "@/cluster/keys";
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
    const mediaPath = (id: string) => path.resolve(process.cwd(), "media", id);
    const groupImage = (id: string) =>
      [
        {
          key: { id },
          message: { imageMessage: { url: `https://example.com/${id}` } },
        },
      ] as any;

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
      expect(first?.DEDUPE1).toBeDefined();
      expect(second?.DEDUPE1).toBe(first?.DEDUPE1);
      expect(await file(mediaPath("DEDUPE1")).exists()).toBe(true);
    });

    it("skips the download when this instance already stored the file", async () => {
      await file(mediaPath("DEDUPE2")).write("stored-bytes");
      stringData.set(mediaOwnerKey("DEDUPE2"), instanceId);

      const result = await downloadMediaFromMessages(groupImage("DEDUPE2"), {
        includeMedia: true,
      });

      expect(downloadContentFromMessage).not.toHaveBeenCalled();
      expect(result?.DEDUPE2).toBe(
        Buffer.from("stored-bytes").toString("base64"),
      );
    });

    it("downloads again when the owner key points here but the file is gone", async () => {
      await unlink(mediaPath("DEDUPE3")).catch(() => {});
      stringData.set(mediaOwnerKey("DEDUPE3"), instanceId);

      await downloadMediaFromMessages(groupImage("DEDUPE3"));

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
    });

    it("leaves the download to the instance that holds the file and keeps it out of extra", async () => {
      stringData.set(mediaOwnerKey("DEDUPE4"), "other-instance");

      const result = await downloadMediaFromMessages(groupImage("DEDUPE4"), {
        includeMedia: true,
      });

      expect(downloadContentFromMessage).not.toHaveBeenCalled();
      expect(result).toBeNull();
    });

    it("waits for the instance holding the claim and does not download", async () => {
      stringData.set(mediaClaimKey("DEDUPE5"), "other-instance#x#1");
      const realGet = (redis.get as any).getMockImplementation();
      let reads = 0;
      (redis.get as any).mockImplementation(async (key: string) => {
        if (key === mediaOwnerKey("DEDUPE5")) {
          reads += 1;
          if (reads === 3) {
            stringData.set(mediaOwnerKey("DEDUPE5"), "other-instance");
          }
        }
        return realGet(key);
      });

      try {
        await downloadMediaFromMessages(groupImage("DEDUPE5"));
      } finally {
        (redis.get as any).mockImplementation(realGet);
      }

      expect(downloadContentFromMessage).not.toHaveBeenCalled();
      expect(reads).toBeGreaterThanOrEqual(3);
    });

    it("takes over when the claim holder gives up without storing the file", async () => {
      await unlink(mediaPath("DEDUPE6")).catch(() => {});
      stringData.set(mediaClaimKey("DEDUPE6"), "other-instance#x#1");
      const realGet = (redis.get as any).getMockImplementation();
      let reads = 0;
      (redis.get as any).mockImplementation(async (key: string) => {
        if (key === mediaOwnerKey("DEDUPE6")) {
          reads += 1;
          if (reads === 2) {
            stringData.delete(mediaClaimKey("DEDUPE6"));
          }
        }
        return realGet(key);
      });

      try {
        await downloadMediaFromMessages(groupImage("DEDUPE6"));
      } finally {
        (redis.get as any).mockImplementation(realGet);
      }

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
      expect(stringData.get(mediaOwnerKey("DEDUPE6"))).toBe(instanceId);
    });

    it("claims with a TTL and releases the claim when the download fails", async () => {
      mockDownloadContent.mockRejectedValueOnce(new Error("cdn down"));
      const setCalls: string[] = [];
      const realSet = (redis.set as any).getMockImplementation();
      (redis.set as any).mockImplementation(
        async (key: string, value: string, options?: any) => {
          if (key === mediaClaimKey("DEDUPE7")) {
            setCalls.push(key);
          }
          return realSet(key, value, options);
        },
      );

      try {
        await downloadMediaFromMessages(groupImage("DEDUPE7"));
      } finally {
        (redis.set as any).mockImplementation(realSet);
      }

      expect(setCalls).toHaveLength(1);
      expect(stringData.has(mediaClaimKey("DEDUPE7"))).toBe(false);
    });

    it("writes the claim with an expiry so a dead holder cannot block the file", async () => {
      await unlink(mediaPath("DEDUPE8")).catch(() => {});
      let claimExpiry: unknown;
      const realSet = (redis.set as any).getMockImplementation();
      (redis.set as any).mockImplementation(
        async (key: string, value: string, options?: any) => {
          const result = await realSet(key, value, options);
          if (key === mediaClaimKey("DEDUPE8")) {
            claimExpiry = expirations.get(key);
          }
          return result;
        },
      );

      try {
        await downloadMediaFromMessages(groupImage("DEDUPE8"));
      } finally {
        (redis.set as any).mockImplementation(realSet);
      }

      expect(claimExpiry).toEqual({ type: "EX", value: expect.any(Number) });
      expect((claimExpiry as { value: number }).value).toBeGreaterThan(0);
    });

    it("downloads the file itself when the claim holder never stores it", async () => {
      await unlink(mediaPath("DEDUPE10")).catch(() => {});
      stringData.set(mediaClaimKey("DEDUPE10"), "other-instance#x#1");

      await downloadMediaFromMessages(groupImage("DEDUPE10"));

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
      expect(stringData.get(mediaOwnerKey("DEDUPE10"))).toBe(instanceId);
      // The claim it waited on is still the other holder's.
      expect(stringData.get(mediaClaimKey("DEDUPE10"))).toBe(
        "other-instance#x#1",
      );
    });

    it("does not release a claim another connection took after this one expired", async () => {
      await unlink(mediaPath("DEDUPE11")).catch(() => {});
      mockDownloadContent.mockImplementationOnce(async () => {
        // The claim outlived its TTL mid-download and another connection
        // took it over.
        stringData.set(mediaClaimKey("DEDUPE11"), "other-instance#x#2");
        async function* generate() {
          yield Buffer.from("late");
        }
        return generate();
      });

      await downloadMediaFromMessages(groupImage("DEDUPE11"));

      expect(stringData.get(mediaClaimKey("DEDUPE11"))).toBe(
        "other-instance#x#2",
      );
    });

    it("rewrites the audio mimetype on the connection that did not download", async () => {
      await file(mediaPath("DEDUPE9")).write("ogg");
      stringData.set(mediaOwnerKey("DEDUPE9"), instanceId);
      const messages = [
        {
          key: { id: "DEDUPE9" },
          message: {
            audioMessage: {
              url: "https://example.com/a",
              mimetype: "audio/mp4",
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
