import { afterEach, describe, expect, it } from "bun:test";
// Deep specifiers on purpose, as in statusStanzaAck.spec.ts: the preload mocks
// "@whiskeysockets/baileys", and the package has no "exports" map, so these
// paths resolve the real, patched files.
import makeWASocket from "@whiskeysockets/baileys/lib/Socket/index.js";
import { initAuthCreds } from "@whiskeysockets/baileys/lib/Utils/auth-utils.js";
import pino from "pino";

// Issue #415: a WebSocket that closed without a stream:error used to end the
// socket with a bare 428 "Connection Terminated", dropping the close code that
// tells our network (1006) from WhatsApp's edge (1000/1001).
let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
});

async function closeFromServer(code: number, reason: string) {
  const server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      if (srv.upgrade(req)) return;
      return new Response("upgrade required", { status: 426 });
    },
    websocket: {
      // The first message is the ClientHello: answer it by closing.
      message(ws) {
        ws.close(code, reason);
      },
    },
  });
  const sock = makeWASocket({
    waWebSocketUrl: `ws://127.0.0.1:${server.port}/ws/chat`,
    auth: {
      creds: initAuthCreds(),
      keys: { get: async () => ({}), set: async () => {} },
    },
    logger: pino({ level: "silent" }) as never,
    connectTimeoutMs: 20_000,
    markOnlineOnConnect: false,
  });
  cleanup = () => {
    sock.ev.removeAllListeners(undefined as never);
    server.stop(true);
  };
  const error = await new Promise<{
    output?: { statusCode?: number };
    data?: unknown;
  }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("never closed")), 5_000);
    sock.ev.on("connection.update", ({ connection, lastDisconnect }) => {
      if (connection === "close") {
        clearTimeout(timer);
        resolve(lastDisconnect?.error as never);
      }
    });
  });
  return error;
}

describe("WebSocket close code patch", () => {
  it("keeps the close code and reason on the 428 error", async () => {
    const error = await closeFromServer(4000, "draining");
    expect(error.output?.statusCode).toBe(428);
    expect(error.data).toEqual({ wsCode: 4000, wsReason: "draining" });
  });

  it("leaves the reason undefined when the close frame has none", async () => {
    const error = await closeFromServer(1000, "");
    expect(error.data).toEqual({ wsCode: 1000, wsReason: undefined });
  });
});
