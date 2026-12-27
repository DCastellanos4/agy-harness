import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DisconnectReason, type BaileysEventMap, type WAMessage } from "@whiskeysockets/baileys";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WhatsAppAdapter,
  type WhatsAppSocketLike,
} from "../../src/adapters/inbound/whatsapp/whatsapp-adapter.js";
import { normalizeWhatsAppId } from "../../src/adapters/inbound/whatsapp/whatsapp-utils.js";
import { createSilentLogger } from "../../src/adapters/outbound/logging/structured-logger.js";
import type { IncomingMessage } from "../../src/core/domain/message.js";

class FakeWhatsAppSocket implements WhatsAppSocketLike {
  private readonly emitter = new EventEmitter();
  readonly sent: Array<{ jid: string; content: unknown }> = [];
  ended = false;

  ev = {
    on: <K extends keyof BaileysEventMap>(
      event: K,
      listener: (arg: BaileysEventMap[K]) => void | Promise<void>,
    ) => {
      this.emitter.on(event, listener);
    },
  };

  emit<K extends keyof BaileysEventMap>(event: K, arg: BaileysEventMap[K]): void {
    this.emitter.emit(event, arg);
  }

  async sendMessage(jid: string, content: unknown): Promise<unknown> {
    this.sent.push({ jid, content });
    return {};
  }

  async sendPresenceUpdate(): Promise<void> {}

  end(): void {
    this.ended = true;
  }
}

describe("normalizeWhatsAppId", () => {
  it("normalizes phone numbers, JIDs, device suffixes, and LIDs consistently", () => {
    expect(normalizeWhatsAppId("+34 612-345-678")).toBe("34612345678");
    expect(normalizeWhatsAppId("34612345678@s.whatsapp.net")).toBe("34612345678");
    expect(normalizeWhatsAppId("34612345678:12@s.whatsapp.net")).toBe("34612345678");
    expect(normalizeWhatsAppId("99887766:2@lid")).toBe("99887766@lid");
  });
});

describe("WhatsAppAdapter", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.map((d) => fs.rm(d, { recursive: true, force: true })));
    tempDirs.length = 0;
  });

  it("ignores fromMe/status broadcasts, uses lazy media download, and sends chunked text + files", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-wa-test-"));
    tempDirs.push(dir);
    const sock = new FakeWhatsAppSocket();
    const downloadMedia = vi.fn(async () => Buffer.from("fake-image-bytes"));

    const adapter = new WhatsAppAdapter({
      authDir: path.join(dir, "auth"),
      attachmentsDir: path.join(dir, "attachments"),
      logger: createSilentLogger(),
      createSocket: async () => ({ sock, saveCreds: async () => {} }),
      downloadMedia,
    });

    const received: IncomingMessage[] = [];
    await adapter.start(async (msg) => {
      received.push(msg);
    });

    sock.emit("connection.update", { connection: "open" });
    sock.emit("messages.upsert", {
      type: "notify",
      messages: [
        {
          key: { id: "skip-self", fromMe: true, remoteJid: "34600000000@s.whatsapp.net" },
          message: { conversation: "own message" },
        } as WAMessage,
        {
          key: { id: "skip-status", fromMe: false, remoteJid: "status@broadcast" },
          message: { conversation: "status update" },
        } as WAMessage,
        {
          key: {
            id: "msg-img",
            fromMe: false,
            remoteJid: "12345678@lid",
            remoteJidAlt: "34612345678@s.whatsapp.net",
          },
          pushName: "David",
          message: {
            imageMessage: {
              caption: "check screenshot",
              mimetype: "image/png",
              fileLength: 16,
            },
          },
        } as unknown as WAMessage,
      ],
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(received).toHaveLength(1);
    expect(received[0]?.senderId).toBe("34612345678");
    expect(received[0]?.target).toEqual({
      channel: "whatsapp",
      threadId: "12345678@lid",
      replyToMessageId: "msg-img",
    });
    expect(downloadMedia).not.toHaveBeenCalled();

    const resolved = await received[0]?.resolveText?.();
    expect(downloadMedia).toHaveBeenCalledTimes(1);
    expect(resolved).toContain("check screenshot");
    expect(resolved).toContain('[User attached WhatsApp image: "');

    const imgFile = path.join(dir, "reply.png");
    const txtFile = path.join(dir, "notes.txt");
    await fs.writeFile(imgFile, "png", "utf8");
    await fs.writeFile(txtFile, "notes", "utf8");

    const longText = "a".repeat(4200);
    await adapter.sendMessage(
      { channel: "whatsapp", threadId: "12345678@lid" },
      {
        text: longText,
        attachments: [{ path: imgFile, caption: "chart" }, { path: txtFile }],
      },
    );

    expect(sock.sent).toHaveLength(4);
    expect((sock.sent[0]?.content as { text: string }).text.length).toBeLessThanOrEqual(4096);
    expect((sock.sent[2]?.content as { image?: Buffer }).image).toBeInstanceOf(Buffer);
    expect((sock.sent[3]?.content as { fileName?: string }).fileName).toBe("notes.txt");

    sock.sent.length = 0;
    await adapter.sendMessage(
      { channel: "whatsapp", threadId: "12345678@lid" },
      { text: "", attachments: [{ path: imgFile }] },
    );
    expect(sock.sent).toHaveLength(1);
    expect((sock.sent[0]?.content as { image?: Buffer }).image).toBeInstanceOf(Buffer);

    await adapter.stop();
    expect(sock.ended).toBe(true);
  });

  it("reconnects after transient disconnects but stops reconnecting on loggedOut", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-wa-reconn-"));
    tempDirs.push(dir);
    const sockets: FakeWhatsAppSocket[] = [];
    const adapter = new WhatsAppAdapter({
      authDir: path.join(dir, "auth"),
      attachmentsDir: path.join(dir, "attachments"),
      reconnectDelayMs: 15,
      logger: createSilentLogger(),
      createSocket: async () => {
        const sock = new FakeWhatsAppSocket();
        sockets.push(sock);
        return { sock, saveCreds: async () => {} };
      },
    });

    await adapter.start(async () => {});
    expect(sockets).toHaveLength(1);

    sockets[0]?.emit("connection.update", {
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: 408 } } as unknown as Error },
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(sockets).toHaveLength(2);

    sockets[1]?.emit("connection.update", {
      connection: "close",
      lastDisconnect: {
        error: { output: { statusCode: DisconnectReason.loggedOut } } as unknown as Error,
      },
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(sockets).toHaveLength(2);

    await adapter.stop();
  });
});
