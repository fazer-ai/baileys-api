import { beforeEach, describe, expect, it, type mock } from "bun:test";
import { unlink } from "node:fs/promises";
import path from "node:path";
import { downloadContentFromMessage } from "@whiskeysockets/baileys";
import { file } from "bun";
import { instanceId } from "@/cluster/identity";
import {
  clusterKeys,
  mediaClaimKey,
  mediaFingerprintKey,
  mediaOwnerKey,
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
    const mediaPath = (id: string) => path.resolve(process.cwd(), "media", id);
    const fingerprintOf = (id: string) =>
      Buffer.from(`sha-of-${id}`).toString("base64");
    const claimOf = (id: string) => mediaClaimKey(`${id}:${fingerprintOf(id)}`);
    const groupImage = (id: string, sha = `sha-of-${id}`) =>
      [
        {
          key: { id },
          message: {
            imageMessage: {
              url: `https://example.com/${id}`,
              fileSha256: Buffer.from(sha),
            },
          },
        },
      ] as any;
    const storedHere = async (id: string, bytes = "stored-bytes") => {
      await file(mediaPath(id)).write(bytes);
      stringData.set(mediaOwnerKey(id), instanceId);
      stringData.set(mediaFingerprintKey(id), fingerprintOf(id));
    };
    const storedOn = (id: string, owner: string) => {
      stringData.set(mediaOwnerKey(id), owner);
      stringData.set(mediaFingerprintKey(id), fingerprintOf(id));
    };
    // Runs `body` with redis.get answering through `spy` first.
    const withGetSpy = async (
      spy: (key: string) => void,
      body: () => Promise<unknown>,
    ) => {
      const realGet = (redis.get as any).getMockImplementation();
      (redis.get as any).mockImplementation(async (key: string) => {
        spy(key);
        return realGet(key);
      });
      try {
        await body();
      } finally {
        (redis.get as any).mockImplementation(realGet);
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
      expect(first?.DEDUPE1).toBeDefined();
      expect(second?.DEDUPE1).toBe(first?.DEDUPE1);
      expect(await file(mediaPath("DEDUPE1")).exists()).toBe(true);
    });

    it("does not share media between messages that reuse an id with other bytes", async () => {
      await Promise.all([
        downloadMediaFromMessages(groupImage("DEDUPE2", "sha-a")),
        downloadMediaFromMessages(groupImage("DEDUPE2", "sha-b")),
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

    it("downloads again when the stored file under the id has another hash", async () => {
      await storedHere("DEDUPE4");
      stringData.set(mediaFingerprintKey("DEDUPE4"), "other-hash");

      await downloadMediaFromMessages(groupImage("DEDUPE4"));

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
      expect(stringData.get(mediaFingerprintKey("DEDUPE4"))).toBe(
        fingerprintOf("DEDUPE4"),
      );
    });

    it("downloads again when the owner key points here but the file is gone", async () => {
      await unlink(mediaPath("DEDUPE5")).catch(() => {});
      storedOn("DEDUPE5", instanceId);

      await downloadMediaFromMessages(groupImage("DEDUPE5"));

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
    });

    it("never shares media whose message carries no hash", async () => {
      const unhashed = (id: string) =>
        [
          {
            key: { id },
            message: { imageMessage: { url: `https://example.com/${id}` } },
          },
        ] as any;
      stringData.set(mediaOwnerKey("DEDUPE6"), "other-instance");

      await Promise.all([
        downloadMediaFromMessages(unhashed("DEDUPE6")),
        downloadMediaFromMessages(unhashed("DEDUPE6")),
      ]);

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(2);
      expect(stringData.has(mediaFingerprintKey("DEDUPE6"))).toBe(false);
    });

    describe("a file stored on another instance", () => {
      it("is reused by a worker while that instance is alive", async () => {
        storedOn("DEDUPE7", "other-instance");
        stringData.set(clusterKeys.instance("other-instance"), "{}");

        await asWorker(() => downloadMediaFromMessages(groupImage("DEDUPE7")));

        expect(downloadContentFromMessage).not.toHaveBeenCalled();
      });

      it("is downloaded again when that instance is gone", async () => {
        storedOn("DEDUPE8", "dead-instance");

        await asWorker(() => downloadMediaFromMessages(groupImage("DEDUPE8")));

        expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
        expect(stringData.get(mediaOwnerKey("DEDUPE8"))).toBe(instanceId);
      });

      it("is downloaded again in standalone mode, which has no proxy to reach it", async () => {
        storedOn("DEDUPE9", "other-instance");
        stringData.set(clusterKeys.instance("other-instance"), "{}");

        await downloadMediaFromMessages(groupImage("DEDUPE9"));

        expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
      });

      it("is downloaded here when the caller wants the bytes inline", async () => {
        storedOn("DEDUPE10", "other-instance");
        stringData.set(clusterKeys.instance("other-instance"), "{}");

        let result: Record<string, string> | null = null;
        await asWorker(async () => {
          result = await downloadMediaFromMessages(groupImage("DEDUPE10"), {
            includeMedia: true,
          });
        });

        expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
        expect(
          (result as Record<string, string> | null)?.DEDUPE10,
        ).toBeDefined();
      });

      it("is downloaded again once the sweep may already have removed it", async () => {
        storedOn("DEDUPE11", "other-instance");
        stringData.set(clusterKeys.instance("other-instance"), "{}");
        const cleanup = config.media.cleanupEnabled;
        config.media.cleanupEnabled = true;
        expirations.set(mediaOwnerKey("DEDUPE11"), {
          type: "PX",
          value: config.media.cleanupIntervalMs - 1,
        });

        try {
          await asWorker(() =>
            downloadMediaFromMessages(groupImage("DEDUPE11")),
          );
        } finally {
          config.media.cleanupEnabled = cleanup;
        }

        expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
      });
    });

    it("waits for the connection holding the claim and does not download", async () => {
      stringData.set(claimOf("DEDUPE12"), "other-instance#x#1");
      stringData.set(clusterKeys.instance("other-instance"), "{}");
      let reads = 0;

      await asWorker(() =>
        withGetSpy(
          (key) => {
            if (key === mediaOwnerKey("DEDUPE12")) {
              reads += 1;
              if (reads === 3) {
                storedOn("DEDUPE12", "other-instance");
              }
            }
          },
          () => downloadMediaFromMessages(groupImage("DEDUPE12")),
        ),
      );

      expect(downloadContentFromMessage).not.toHaveBeenCalled();
      expect(reads).toBeGreaterThanOrEqual(3);
    });

    it("takes over when the claim holder gives up without storing the file", async () => {
      await unlink(mediaPath("DEDUPE13")).catch(() => {});
      stringData.set(claimOf("DEDUPE13"), "other-instance#x#1");
      let reads = 0;

      await withGetSpy(
        (key) => {
          if (key === mediaOwnerKey("DEDUPE13")) {
            reads += 1;
            if (reads === 2) {
              stringData.delete(claimOf("DEDUPE13"));
            }
          }
        },
        () => downloadMediaFromMessages(groupImage("DEDUPE13")),
      );

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
      expect(stringData.get(mediaOwnerKey("DEDUPE13"))).toBe(instanceId);
    });

    it("does not download when the file lands between its check and its claim", async () => {
      let reads = 0;

      await withGetSpy(
        (key) => {
          if (key === mediaOwnerKey("DEDUPE14")) {
            reads += 1;
            if (reads === 2) {
              storedOn("DEDUPE14", instanceId);
            }
          }
        },
        async () => {
          await file(mediaPath("DEDUPE14")).write("stored-bytes");
          await downloadMediaFromMessages(groupImage("DEDUPE14"));
        },
      );

      expect(downloadContentFromMessage).not.toHaveBeenCalled();
      expect(stringData.has(claimOf("DEDUPE14"))).toBe(false);
    });

    it("releases the claim when the download fails", async () => {
      mockDownloadContent.mockRejectedValueOnce(new Error("cdn down"));

      await downloadMediaFromMessages(groupImage("DEDUPE15"));

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
      expect(stringData.has(claimOf("DEDUPE15"))).toBe(false);
    });

    it("writes the claim with an expiry so a dead holder cannot block the file", async () => {
      await unlink(mediaPath("DEDUPE16")).catch(() => {});
      let claimExpiry: unknown;
      const realSet = (redis.set as any).getMockImplementation();
      (redis.set as any).mockImplementation(
        async (key: string, value: string, options?: any) => {
          const result = await realSet(key, value, options);
          if (key === claimOf("DEDUPE16")) {
            claimExpiry = expirations.get(key);
          }
          return result;
        },
      );

      try {
        await downloadMediaFromMessages(groupImage("DEDUPE16"));
      } finally {
        (redis.set as any).mockImplementation(realSet);
      }

      expect(claimExpiry).toEqual({ type: "EX", value: expect.any(Number) });
      expect((claimExpiry as { value: number }).value).toBeGreaterThan(0);
    });

    it("takes the claim over from a holder that kept it for the whole wait", async () => {
      await unlink(mediaPath("DEDUPE17")).catch(() => {});
      stringData.set(claimOf("DEDUPE17"), "other-instance#x#1");

      await downloadMediaFromMessages(groupImage("DEDUPE17"));

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(1);
      expect(stringData.get(mediaOwnerKey("DEDUPE17"))).toBe(instanceId);
      // Taken over, then released after the download.
      expect(stringData.has(claimOf("DEDUPE17"))).toBe(false);
    });

    it("keeps waiting when another waiter took the stale claim over first", async () => {
      stringData.set(claimOf("DEDUPE18"), "other-instance#x#1");
      stringData.set(clusterKeys.instance("other-instance"), "{}");
      const realEval = (redis.eval as any).getMockImplementation();
      (redis.eval as any).mockImplementation(
        async (script: string, opts: any) => {
          if (
            script.includes("steal-if-stale") &&
            opts.keys[0] === claimOf("DEDUPE18")
          ) {
            // Another waiter won the election, then stored the file.
            stringData.set(claimOf("DEDUPE18"), "third-instance#y#1");
            storedOn("DEDUPE18", "other-instance");
          }
          return realEval(script, opts);
        },
      );

      try {
        await asWorker(() => downloadMediaFromMessages(groupImage("DEDUPE18")));
      } finally {
        (redis.eval as any).mockImplementation(realEval);
      }

      expect(downloadContentFromMessage).not.toHaveBeenCalled();
    });

    it("does not release a claim another connection took after this one expired", async () => {
      await unlink(mediaPath("DEDUPE19")).catch(() => {});
      mockDownloadContent.mockImplementationOnce(async () => {
        // The claim outlived its TTL mid-download and another connection
        // took it over.
        stringData.set(claimOf("DEDUPE19"), "other-instance#x#2");
        async function* generate() {
          yield Buffer.from("late");
        }
        return generate();
      });

      await downloadMediaFromMessages(groupImage("DEDUPE19"));

      expect(stringData.get(claimOf("DEDUPE19"))).toBe("other-instance#x#2");
    });

    it("lets a waiting connection retry when the shared download fails", async () => {
      await unlink(mediaPath("DEDUPE20")).catch(() => {});
      mockDownloadContent.mockRejectedValueOnce(new Error("transient"));

      const [first, second] = await Promise.all([
        downloadMediaFromMessages(groupImage("DEDUPE20"), {
          includeMedia: true,
        }),
        downloadMediaFromMessages(groupImage("DEDUPE20"), {
          includeMedia: true,
        }),
      ]);

      expect(downloadContentFromMessage).toHaveBeenCalledTimes(2);
      expect(first).toBeNull();
      expect(second?.DEDUPE20).toBeDefined();
    });

    it("rewrites the audio mimetype on the connection that did not download", async () => {
      await storedHere("DEDUPE21", "ogg");
      const messages = [
        {
          key: { id: "DEDUPE21" },
          message: {
            audioMessage: {
              url: "https://example.com/a",
              mimetype: "audio/mp4",
              fileSha256: Buffer.from("sha-of-DEDUPE21"),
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
