import fs from "node:fs/promises";
import path from "node:path";
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  extractMessageContent,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  type BaileysEventMap,
  type WAMessage,
} from "@whiskeysockets/baileys";
import qrcodeTerminal from "qrcode-terminal";
import type { IncomingMessage, OutgoingMessage, ReplyTarget } from "../../../core/domain/message.js";
import type { ChannelPort, MessageHandler } from "../../../core/ports/channel-port.js";
import type { LoggerPort } from "../../../core/ports/logger-port.js";
import {
  MAX_INBOUND_ATTACHMENT_BYTES,
  saveInboundAttachment,
} from "../shared/attachments.js";
import { chunkText } from "../shared/chunking.js";
import {
  inferWhatsAppExtension,
  isImageExtension,
  normalizeWhatsAppId,
} from "./whatsapp-utils.js";

const WHATSAPP_MAX_CHUNK_CHARS = 4096;

export interface WhatsAppSocketLike {
  ev: {
    on<K extends keyof BaileysEventMap>(
      event: K,
      listener: (arg: BaileysEventMap[K]) => void | Promise<void>,
    ): void;
  };
  sendMessage(
    jid: string,
    content:
      | { text: string }
      | { image: Buffer; caption?: string }
      | { document: Buffer; mimetype: string; fileName: string; caption?: string },
  ): Promise<unknown>;
  sendPresenceUpdate?(type: "composing" | "paused", jid: string): Promise<void>;
  end(error?: Error): Promise<void> | void;
}

export interface WhatsAppAdapterOptions {
  readonly authDir: string;
  readonly attachmentsDir: string;
  readonly logger: LoggerPort;
  readonly reconnectDelayMs?: number;
  readonly onQr?: (qr: string) => void;
  readonly createSocket?: () => Promise<{
    sock: WhatsAppSocketLike;
    saveCreds: () => Promise<void>;
  }>;
  readonly downloadMedia?: (msg: WAMessage) => Promise<Buffer>;
}

interface ExtractedMediaInfo {
  readonly kind: "image" | "document" | "audio" | "video";
  readonly filename: string;
  readonly sizeBytes?: number;
}

/**
 * Baileys-backed WhatsApp Web adapter using persistent multi-file auth state.
 * Note: WhatsApp treats Baileys as a linked companion device; users scan a terminal
 * QR code on initial interactive startup and reuse credentials thereafter.
 */
export class WhatsAppAdapter implements ChannelPort {
  readonly id = "whatsapp" as const;
  private readonly authDir: string;
  private readonly attachmentsDir: string;
  private readonly logger: LoggerPort;
  private readonly reconnectDelayMs: number;
  private readonly onQr?: (qr: string) => void;
  private readonly createSocketFn?: WhatsAppAdapterOptions["createSocket"];
  private readonly downloadMediaFn: (msg: WAMessage) => Promise<Buffer>;

  private sock: WhatsAppSocketLike | null = null;
  private onMessage?: MessageHandler;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private stopping = false;

  constructor(options: WhatsAppAdapterOptions) {
    this.authDir = path.resolve(options.authDir);
    this.attachmentsDir = options.attachmentsDir;
    this.logger = options.logger.child("whatsapp");
    this.reconnectDelayMs = options.reconnectDelayMs ?? 3_000;
    this.onQr = options.onQr;
    this.createSocketFn = options.createSocket;
    this.downloadMediaFn =
      options.downloadMedia ??
      (async (msg) => {
        const result = await downloadMediaMessage(msg, "buffer", {});
        return Buffer.isBuffer(result) ? result : Buffer.from(result);
      });
  }

  async start(onMessage: MessageHandler): Promise<void> {
    this.stopping = false;
    this.onMessage = onMessage;
    await fs.mkdir(this.authDir, { recursive: true });
    await this.connect();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const current = this.sock;
    this.sock = null;
    await current?.end(undefined);
    this.logger.info("WhatsApp adapter stopped");
  }

  async sendTyping(target: ReplyTarget): Promise<void> {
    await this.sock?.sendPresenceUpdate?.("composing", target.threadId).catch(() => {});
  }

  async sendMessage(target: ReplyTarget, message: OutgoingMessage): Promise<void> {
    if (!this.sock) {
      throw new Error("WhatsApp socket is not connected.");
    }

    const hasAttachments = (message.attachments?.length ?? 0) > 0;
    if (message.text.trim() || !hasAttachments) {
      const chunks = chunkText(message.text, WHATSAPP_MAX_CHUNK_CHARS);
      for (const chunk of chunks) {
        await this.sock.sendMessage(target.threadId, { text: chunk });
      }
    }

    for (const attachment of message.attachments ?? []) {
      const bytes = await fs.readFile(attachment.path);
      const fileName = path.basename(attachment.path);
      if (isImageExtension(fileName)) {
        await this.sock.sendMessage(target.threadId, {
          image: bytes,
          ...(attachment.caption ? { caption: attachment.caption } : {}),
        });
      } else {
        await this.sock.sendMessage(target.threadId, {
          document: bytes,
          mimetype: "application/octet-stream",
          fileName,
          ...(attachment.caption ? { caption: attachment.caption } : {}),
        });
      }
    }
  }

  private async connect(): Promise<void> {
    const { sock, saveCreds } = this.createSocketFn
      ? await this.createSocketFn()
      : await this.createDefaultSocket();
    this.sock = sock;

    sock.ev.on("creds.update", () => void saveCreds());

    sock.ev.on("connection.update", ({ connection, lastDisconnect, qr }) => {
      if (qr) {
        this.handleQr(qr);
      }

      if (connection === "open") {
        this.reconnectAttempt = 0;
        this.logger.info("WhatsApp adapter connected", { authDir: this.authDir });
        return;
      }

      if (connection === "close") {
        const statusCode = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)
          ?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;

        if (this.stopping || loggedOut) {
          if (loggedOut) {
            this.logger.error(
              "WhatsApp session logged out; delete WHATSAPP_AUTH_DIR and run interactively to scan a new QR code",
              { authDir: this.authDir, statusCode },
            );
          }
          return;
        }

        this.scheduleReconnect(statusCode);
      }
    });

    sock.ev.on("messages.upsert", ({ messages, type }) => {
      if (type !== "notify" || !this.onMessage) return;
      for (const msg of messages) {
        const incoming = this.buildIncomingMessage(msg);
        if (!incoming) continue;
        void this.onMessage(incoming).catch((err) => {
          this.logger.error("WhatsApp message handler error", {
            senderId: incoming.senderId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    });
  }

  private async createDefaultSocket(): Promise<{
    sock: WhatsAppSocketLike;
    saveCreds: () => Promise<void>;
  }> {
    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
    const versionInfo = await fetchLatestBaileysVersion().catch(() => undefined);
    const silentBaileysLogger = createSilentBaileysLogger();
    const sock = makeWASocket({
      auth: state,
      ...(versionInfo?.version ? { version: versionInfo.version } : {}),
      logger: silentBaileysLogger as never,
      browser: Browsers.appropriate("agy-harness"),
      syncFullHistory: false,
      markOnlineOnConnect: false,
    });
    return { sock: sock as unknown as WhatsAppSocketLike, saveCreds };
  }

  private handleQr(qr: string): void {
    if (this.onQr) {
      this.onQr(qr);
      return;
    }
    if (process.stdout.isTTY) {
      console.log("\n[WhatsApp] Scan this QR code in WhatsApp -> Linked Devices:");
      qrcodeTerminal.generate(qr, { small: true });
      return;
    }
    this.logger.warn(
      "WhatsApp QR pairing required: run interactively (npm run start) once to scan the QR code",
      { authDir: this.authDir },
    );
  }

  private scheduleReconnect(statusCode?: number): void {
    if (this.reconnectTimer || this.stopping) return;
    this.reconnectAttempt += 1;
    const delayMs = Math.min(30_000, this.reconnectDelayMs * this.reconnectAttempt);
    this.logger.warn("WhatsApp connection closed; scheduling reconnect", {
      statusCode,
      attempt: this.reconnectAttempt,
      delayMs,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopping) return;
      void this.connect().catch((err) => {
        this.logger.error("WhatsApp reconnect failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        this.scheduleReconnect();
      });
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private buildIncomingMessage(msg: WAMessage): IncomingMessage | null {
    if (!msg.message || msg.key.fromMe) return null;

    const remoteJid = msg.key.remoteJid;
    if (!remoteJid || remoteJid === "status@broadcast" || remoteJid.endsWith("@newsletter")) {
      return null;
    }

    const isGroup = remoteJid.endsWith("@g.us");
    const rawSenderJid = isGroup
      ? (msg.key.participantAlt ?? msg.key.participant ?? "")
      : (msg.key.remoteJidAlt ?? remoteJid);
    const senderId = normalizeWhatsAppId(rawSenderJid);
    if (!senderId) return null;

    const content = extractMessageContent(msg.message);
    if (!content) return null;

    const baseText = (
      content.conversation ??
      content.extendedTextMessage?.text ??
      content.imageMessage?.caption ??
      content.videoMessage?.caption ??
      content.documentMessage?.caption ??
      ""
    ).trim();

    const media = extractMediaInfo(content, msg.key.id ?? `${Date.now()}`);
    if (!baseText && !media) return null;

    const initialText = baseText || (media ? `[WhatsApp ${media.kind}]` : "");

    return {
      id: msg.key.id ?? `${Date.now()}`,
      target: {
        channel: "whatsapp",
        threadId: remoteJid,
        ...(msg.key.id ? { replyToMessageId: msg.key.id } : {}),
      },
      senderId,
      ...(msg.pushName ? { senderName: msg.pushName } : {}),
      text: initialText,
      ...(media
        ? {
            resolveText: async () => {
              const savedPath = await this.saveInboundMedia(msg, remoteJid, media);
              if (!savedPath) return initialText;
              const marker = `[User attached WhatsApp ${media.kind}: "${savedPath}"]`;
              return baseText ? `${baseText}\n\n${marker}` : marker;
            },
          }
        : {}),
      receivedAt: msg.messageTimestamp
        ? new Date(Number(msg.messageTimestamp) * 1000)
        : new Date(),
    };
  }

  private async saveInboundMedia(
    msg: WAMessage,
    threadId: string,
    media: ExtractedMediaInfo,
  ): Promise<string | null> {
    if (media.sizeBytes !== undefined && media.sizeBytes > MAX_INBOUND_ATTACHMENT_BYTES) {
      throw new Error(
        `Attachment "${media.filename}" exceeds ${MAX_INBOUND_ATTACHMENT_BYTES} bytes limit.`,
      );
    }
    const bytes = await this.downloadMediaFn(msg);
    return saveInboundAttachment({
      attachmentsDir: this.attachmentsDir,
      channel: "whatsapp",
      threadId,
      filename: media.filename,
      bytes,
    });
  }
}

function extractMediaInfo(
  content: NonNullable<ReturnType<typeof extractMessageContent>>,
  msgId: string,
): ExtractedMediaInfo | null {
  if (content.imageMessage) {
    return {
      kind: "image",
      filename: `wa-${msgId}${inferWhatsAppExtension(content.imageMessage.mimetype)}`,
      ...(content.imageMessage.fileLength != null
        ? { sizeBytes: Number(content.imageMessage.fileLength) }
        : {}),
    };
  }
  if (content.documentMessage) {
    const ext = inferWhatsAppExtension(
      content.documentMessage.mimetype,
      content.documentMessage.fileName,
    );
    const filename = content.documentMessage.fileName || `wa-${msgId}${ext}`;
    return {
      kind: "document",
      filename,
      ...(content.documentMessage.fileLength != null
        ? { sizeBytes: Number(content.documentMessage.fileLength) }
        : {}),
    };
  }
  if (content.audioMessage) {
    return {
      kind: "audio",
      filename: `wa-${msgId}${inferWhatsAppExtension(content.audioMessage.mimetype)}`,
      ...(content.audioMessage.fileLength != null
        ? { sizeBytes: Number(content.audioMessage.fileLength) }
        : {}),
    };
  }
  if (content.videoMessage) {
    return {
      kind: "video",
      filename: `wa-${msgId}${inferWhatsAppExtension(content.videoMessage.mimetype)}`,
      ...(content.videoMessage.fileLength != null
        ? { sizeBytes: Number(content.videoMessage.fileLength) }
        : {}),
    };
  }
  return null;
}

function createSilentBaileysLogger() {
  const noop = () => {};
  const logger = {
    level: "silent",
    trace: noop,
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    fatal: noop,
    child: () => logger,
  };
  return logger;
}
