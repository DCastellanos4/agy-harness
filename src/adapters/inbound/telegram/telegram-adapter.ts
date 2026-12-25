import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Bot, GrammyError, InputFile } from "grammy";
import type { OutgoingMessage, ReplyTarget } from "../../../core/domain/message.js";
import type { ChannelPort, MessageHandler } from "../../../core/ports/channel-port.js";
import type { LoggerPort } from "../../../core/ports/logger-port.js";
import { createSilentLogger } from "../../outbound/logging/structured-logger.js";
import { chunkTelegramMessage } from "./chunking.js";

export interface TelegramAdapterOptions {
  readonly token: string;
  readonly attachmentsDir?: string;
  readonly attachmentMaxAgeMs?: number;
  readonly logger?: LoggerPort;
}

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const DEFAULT_ATTACHMENT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const TELEGRAM_COMMANDS = [
  { command: "help", description: "Show available harness commands" },
  { command: "status", description: "Show user, session, mode, model, and workspace" },
  { command: "mode", description: "Switch mode (accept-edits, auto, plan, yolo)" },
  { command: "model", description: "Switch model for this thread" },
  { command: "workspace", description: "Switch workspace within allowed roots" },
  { command: "new", description: "Start a fresh Antigravity conversation" },
  { command: "session", description: "Attach thread to an existing conversationId" },
  { command: "cancel", description: "Abort the active agent turn" },
];

/**
 * Telegram Driving Adapter using grammy long-polling (no public webhook/domain needed).
 * Handles text + media/document attachments in both directions and prunes stale downloads.
 */
export class TelegramAdapter implements ChannelPort {
  readonly id = "telegram" as const;
  private readonly bot: Bot;
  private readonly logger: LoggerPort;
  private readonly attachmentsDir: string;
  private readonly attachmentMaxAgeMs: number;
  private running = false;

  constructor(private readonly options: TelegramAdapterOptions) {
    this.bot = new Bot(options.token);
    this.logger = (options.logger ?? createSilentLogger()).child("telegram");
    this.attachmentsDir =
      options.attachmentsDir ?? path.join(os.tmpdir(), "agy-harness-attachments");
    this.attachmentMaxAgeMs = options.attachmentMaxAgeMs ?? DEFAULT_ATTACHMENT_MAX_AGE_MS;
  }

  async start(onMessage: MessageHandler): Promise<void> {
    if (this.running) return;

    void pruneOldAttachments(this.attachmentsDir, this.attachmentMaxAgeMs).then((removed) => {
      if (removed > 0) {
        this.logger.info("Pruned expired Telegram attachments", { removed });
      }
    });

    this.bot.on("message", (ctx) => {
      const msg = ctx.message;
      const fromId = msg.from?.id;
      if (!fromId) return;

      const threadId = formatTelegramThreadId(msg.chat.id, msg.message_thread_id);
      const senderName = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(" ").trim();
      const target: ReplyTarget = {
        channel: "telegram",
        threadId,
        replyToMessageId: String(msg.message_id),
      };

      const dispatch = async () => {
        const text = await this.extractPromptFromMessage(ctx, threadId);
        if (!text) {
          return;
        }
        await onMessage({
          id: String(msg.message_id),
          target,
          senderId: String(fromId),
          ...(senderName ? { senderName } : {}),
          text,
          receivedAt: new Date(msg.date * 1000),
        });
      };

      void dispatch().catch((err) => {
        this.logger.error("Failed handling Telegram update", {
          threadId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    });

    this.bot.catch((err) => {
      this.logger.error("Bot polling error", { error: String(err.error) });
    });

    await new Promise<void>((resolve, reject) => {
      let started = false;
      this.bot
        .start({
          onStart: () => {
            started = true;
            this.running = true;
            this.logger.info("Telegram polling connected");
            void this.bot.api.setMyCommands(TELEGRAM_COMMANDS).catch((err) => {
              this.logger.warn("Failed to register Telegram command menu", {
                error: err instanceof Error ? err.message : String(err),
              });
            });
            resolve();
          },
        })
        .catch((err) => {
          this.running = false;
          if (!started) {
            reject(err);
          } else {
            this.logger.error("Polling stopped unexpectedly", { error: String(err) });
          }
        });
    });
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    await this.bot.stop();
  }

  async sendTyping(target: ReplyTarget): Promise<void> {
    const { chatId, messageThreadId } = parseTelegramThreadId(target.threadId);
    await this.bot.api.sendChatAction(chatId, "typing", {
      ...(messageThreadId !== undefined ? { message_thread_id: messageThreadId } : {}),
    });
  }

  async sendMessage(target: ReplyTarget, message: OutgoingMessage): Promise<void> {
    const { chatId, messageThreadId } = parseTelegramThreadId(target.threadId);
    const replyId = target.replyToMessageId ? Number(target.replyToMessageId) : undefined;
    const topicOption = messageThreadId !== undefined ? { message_thread_id: messageThreadId } : {};

    if (message.text.trim().length > 0) {
      const chunks = chunkTelegramMessage(message.text);
      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i] ?? "";
        const baseOptions = {
          ...topicOption,
          ...(i === 0 && replyId && Number.isFinite(replyId)
            ? { reply_parameters: { message_id: replyId } }
            : {}),
        };

        if (message.parseMode === "markdown") {
          try {
            await this.bot.api.sendMessage(chatId, chunk, {
              ...baseOptions,
              parse_mode: "Markdown",
            });
            continue;
          } catch (err) {
            if (!isMarkdownParseError(err)) {
              throw err;
            }
          }
        }

        await this.bot.api.sendMessage(chatId, chunk, baseOptions);
      }
    }

    for (const attachment of message.attachments ?? []) {
      const input = new InputFile(attachment.path);
      const ext = path.extname(attachment.path).toLowerCase();
      const extra = {
        ...topicOption,
        ...(attachment.caption ? { caption: attachment.caption } : {}),
      };

      if (IMAGE_EXTENSIONS.has(ext)) {
        await this.bot.api.sendPhoto(chatId, input, extra);
      } else {
        await this.bot.api.sendDocument(chatId, input, extra);
      }
    }
  }

  private async extractPromptFromMessage(
    ctx: { message: Record<string, any>; getFile: () => Promise<{ file_path?: string }> },
    threadId: string,
  ): Promise<string | null> {
    const msg = ctx.message;
    if (typeof msg.text === "string" && msg.text.trim()) {
      return msg.text;
    }

    const attachmentMeta = pickAttachmentDescriptor(msg);
    if (!attachmentMeta) {
      return typeof msg.caption === "string" && msg.caption.trim() ? msg.caption : null;
    }

    const fileInfo = await ctx.getFile();
    if (!fileInfo.file_path) {
      return typeof msg.caption === "string" && msg.caption.trim()
        ? msg.caption
        : "(Received Telegram media, but Telegram did not return a downloadable file path.)";
    }

    const savedPath = await this.downloadTelegramFile(
      fileInfo.file_path,
      threadId,
      attachmentMeta.suggestedName,
    );
    const caption =
      typeof msg.caption === "string" && msg.caption.trim()
        ? msg.caption.trim()
        : `Please inspect the attached ${attachmentMeta.kind}.`;
    return `[Attachment (${attachmentMeta.kind}) saved at: ${savedPath}]\n${caption}`;
  }

  private async downloadTelegramFile(
    remoteFilePath: string,
    threadId: string,
    suggestedName?: string,
  ): Promise<string> {
    const url = `https://api.telegram.org/file/bot${this.options.token}/${remoteFilePath}`;
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`Telegram file download failed with HTTP ${res.status}`);
    }

    const safeThread = sanitizeAttachmentName(threadId);
    const safeBase = sanitizeAttachmentName(
      suggestedName || path.basename(remoteFilePath) || "attachment.bin",
    );
    const targetDir = path.join(this.attachmentsDir, safeThread);
    await fs.mkdir(targetDir, { recursive: true });
    const targetPath = path.join(targetDir, `${Date.now()}-${safeBase}`);

    const bytes = Buffer.from(await res.arrayBuffer());
    await fs.writeFile(targetPath, bytes);
    return targetPath;
  }
}

/** Deletes downloaded attachments older than `maxAgeMs` and prunes empty thread directories. */
export async function pruneOldAttachments(
  attachmentsDir: string,
  maxAgeMs: number,
  nowMs = Date.now(),
): Promise<number> {
  let removed = 0;
  let entries: string[];
  try {
    entries = await fs.readdir(attachmentsDir);
  } catch {
    return 0;
  }

  const cutoffMs = nowMs - maxAgeMs;
  for (const entry of entries) {
    const fullPath = path.join(attachmentsDir, entry);
    let stat;
    try {
      stat = await fs.stat(fullPath);
    } catch {
      continue;
    }

    if (stat.isDirectory()) {
      removed += await pruneOldAttachments(fullPath, maxAgeMs, nowMs);
      try {
        const remaining = await fs.readdir(fullPath);
        if (remaining.length === 0) {
          await fs.rmdir(fullPath);
        }
      } catch {
        // Ignore concurrent folder changes.
      }
    } else if (stat.isFile() && stat.mtimeMs < cutoffMs) {
      try {
        await fs.unlink(fullPath);
        removed += 1;
      } catch {
        // Ignore locked files.
      }
    }
  }

  return removed;
}

export function sanitizeAttachmentName(raw: string): string {
  const base = path.basename(raw.trim());
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "_");
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "attachment";
}

function pickAttachmentDescriptor(
  msg: Record<string, any>,
): { kind: string; suggestedName?: string } | null {
  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    return { kind: "photo", suggestedName: "photo.jpg" };
  }
  if (msg.document && typeof msg.document === "object") {
    return {
      kind: "document",
      suggestedName:
        typeof msg.document.file_name === "string" ? msg.document.file_name : "document.bin",
    };
  }
  if (msg.voice && typeof msg.voice === "object") {
    return { kind: "voice", suggestedName: "voice.ogg" };
  }
  if (msg.audio && typeof msg.audio === "object") {
    return {
      kind: "audio",
      suggestedName: typeof msg.audio.file_name === "string" ? msg.audio.file_name : "audio.mp3",
    };
  }
  return null;
}

export function formatTelegramThreadId(chatId: number, messageThreadId?: number): string {
  return messageThreadId !== undefined ? `${chatId}:${messageThreadId}` : String(chatId);
}

export function parseTelegramThreadId(threadId: string): {
  chatId: number;
  messageThreadId?: number;
} {
  const [rawChat, rawTopic] = threadId.split(":");
  const chatId = Number(rawChat);
  if (!Number.isFinite(chatId)) {
    throw new Error(`Invalid Telegram threadId "${threadId}".`);
  }
  if (rawTopic !== undefined) {
    const topicId = Number(rawTopic);
    if (Number.isFinite(topicId)) {
      return { chatId, messageThreadId: topicId };
    }
  }
  return { chatId };
}

function isMarkdownParseError(err: unknown): boolean {
  return (
    err instanceof GrammyError &&
    err.error_code === 400 &&
    /parse\s+entities|can't\s+find\s+end/i.test(err.description)
  );
}
