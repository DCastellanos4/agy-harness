import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  Client,
  Events,
  GatewayIntentBits,
  Partials,
  type Attachment,
  type Message,
  type MessageCreateOptions,
} from "discord.js";
import type { OutgoingMessage, ReplyTarget } from "../../../core/domain/message.js";
import type { ChannelPort, MessageHandler } from "../../../core/ports/channel-port.js";
import type { LoggerPort } from "../../../core/ports/logger-port.js";
import { createSilentLogger } from "../../outbound/logging/structured-logger.js";
import { pruneOldAttachments, sanitizeAttachmentName } from "../shared/attachments.js";
import { chunkText } from "../shared/chunking.js";

export interface DiscordAdapterOptions {
  readonly token: string;
  readonly attachmentsDir?: string;
  readonly attachmentMaxAgeMs?: number;
  readonly logger?: LoggerPort;
}

export const DISCORD_MAX_MESSAGE_LENGTH = 2000;
const DISCORD_MAX_FILES_PER_MESSAGE = 10;
const DEFAULT_ATTACHMENT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Discord Driving Adapter using Discord Gateway (WebSocket, no public webhook/domain needed).
 * Supports DMs, server channels, server threads, inbound/outbound attachments, and typing indicators.
 */
export class DiscordAdapter implements ChannelPort {
  readonly id = "discord" as const;
  private readonly client: Client;
  private readonly logger: LoggerPort;
  private readonly attachmentsDir: string;
  private readonly attachmentMaxAgeMs: number;
  private running = false;

  constructor(private readonly options: DiscordAdapterOptions) {
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.MessageContent,
      ],
      partials: [Partials.Channel, Partials.Message],
    });
    this.logger = (options.logger ?? createSilentLogger()).child("discord");
    this.attachmentsDir =
      options.attachmentsDir ?? path.join(os.tmpdir(), "agy-harness-attachments");
    this.attachmentMaxAgeMs = options.attachmentMaxAgeMs ?? DEFAULT_ATTACHMENT_MAX_AGE_MS;
  }

  async start(onMessage: MessageHandler): Promise<void> {
    if (this.running) return;

    void pruneOldAttachments(this.attachmentsDir, this.attachmentMaxAgeMs).then((removed) => {
      if (removed > 0) {
        this.logger.info("Pruned expired Discord attachments", { removed });
      }
    });

    this.client.on(Events.Error, (err) => {
      this.logger.error("Discord client error", { error: err.message });
    });

    this.client.on(Events.Warn, (warning) => {
      this.logger.warn("Discord client warning", { warning });
    });

    this.client.on(Events.MessageCreate, (msg) => {
      void this.handleDiscordMessage(msg, onMessage).catch((err) => {
        this.logger.error("Failed handling Discord message", {
          threadId: msg.channelId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    });

    await new Promise<void>((resolve, reject) => {
      let ready = false;
      this.client.once(Events.ClientReady, (c) => {
        ready = true;
        this.running = true;
        this.logger.info("Discord gateway connected", {
          botTag: c.user.tag,
          botId: c.user.id,
        });
        resolve();
      });

      this.client.login(this.options.token).catch((err) => {
        this.running = false;
        if (!ready) {
          reject(err);
        }
      });
    });
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    await this.client.destroy();
  }

  async sendTyping(target: ReplyTarget): Promise<void> {
    const channel = await this.client.channels.fetch(target.threadId);
    if (channel && "sendTyping" in channel && typeof channel.sendTyping === "function") {
      await channel.sendTyping();
    }
  }

  async sendMessage(target: ReplyTarget, message: OutgoingMessage): Promise<void> {
    const channel = await this.client.channels.fetch(target.threadId);
    if (!channel || !channel.isTextBased() || !("send" in channel)) {
      throw new Error(`Discord channel "${target.threadId}" is unavailable or not text-based.`);
    }

    const replyRef = target.replyToMessageId
      ? { messageReference: target.replyToMessageId, failIfNotExists: false }
      : undefined;

    const trimmed = message.text.trim();
    const chunks = trimmed.length > 0 ? chunkDiscordMessage(trimmed) : [];
    const filePayloads = (message.attachments ?? []).map((att) => ({
      attachment: att.path,
      name: path.basename(att.path),
    }));

    if (chunks.length === 0 && filePayloads.length === 0) {
      return;
    }

    if (chunks.length > 0) {
      for (let i = 0; i < chunks.length; i += 1) {
        const isFirst = i === 0;
        const isLast = i === chunks.length - 1;
        const payload: MessageCreateOptions = {
          content: chunks[i] ?? "",
          ...(isFirst && replyRef ? { reply: replyRef } : {}),
          ...(isLast && filePayloads.length > 0 && filePayloads.length <= DISCORD_MAX_FILES_PER_MESSAGE
            ? { files: filePayloads }
            : {}),
        };
        await channel.send(payload);
      }
      if (filePayloads.length > DISCORD_MAX_FILES_PER_MESSAGE) {
        await sendAttachmentBatches(channel, filePayloads);
      }
      return;
    }

    await sendAttachmentBatches(channel, filePayloads, replyRef);
  }

  private async handleDiscordMessage(msg: Message, onMessage: MessageHandler): Promise<void> {
    if (msg.author.bot) return;

    const threadId = msg.channelId;
    const botId = this.client.user?.id;
    const cleanedContent = stripDiscordBotMention(msg.content ?? "", botId);

    const savedAttachments: string[] = [];
    for (const att of msg.attachments.values()) {
      const savedPath = await this.downloadAttachment(att, threadId);
      savedAttachments.push(savedPath);
    }

    const promptText = buildDiscordPrompt(cleanedContent, savedAttachments);
    if (!promptText) {
      return;
    }

    const senderName = msg.member?.displayName || msg.author.globalName || msg.author.username;

    await onMessage({
      id: msg.id,
      target: {
        channel: "discord",
        threadId,
        replyToMessageId: msg.id,
      },
      senderId: msg.author.id,
      ...(senderName ? { senderName } : {}),
      text: promptText,
      receivedAt: msg.createdAt,
    });
  }

  private async downloadAttachment(att: Attachment, threadId: string): Promise<string> {
    const res = await fetch(att.url);
    if (!res.ok) {
      throw new Error(`Discord attachment download failed with HTTP ${res.status}`);
    }

    const safeThread = sanitizeAttachmentName(`discord-${threadId}`);
    const safeName = sanitizeAttachmentName(att.name || "attachment.bin");
    const targetDir = path.join(this.attachmentsDir, safeThread);
    await fs.mkdir(targetDir, { recursive: true });
    const targetPath = path.join(targetDir, `${Date.now()}-${safeName}`);

    const bytes = Buffer.from(await res.arrayBuffer());
    await fs.writeFile(targetPath, bytes);
    return targetPath;
  }
}

/** Splits replies into Discord-safe chunks (<= 2000 chars). */
export function chunkDiscordMessage(
  text: string,
  maxLength = DISCORD_MAX_MESSAGE_LENGTH,
): string[] {
  return chunkText(text, maxLength);
}

/** Strips a leading `@Bot` mention (e.g. `<@12345>` or `<@!12345>`) without altering inner text. */
export function stripDiscordBotMention(content: string, botUserId?: string): string {
  const trimmed = content.trim();
  if (!botUserId) return trimmed;
  const escaped = botUserId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return trimmed.replace(new RegExp(`^<@!?${escaped}>\\s*`), "").trim();
}

/** Builds a normalized prompt body combining saved attachment markers and message text. */
export function buildDiscordPrompt(
  content: string,
  savedAttachmentPaths: readonly string[],
): string | null {
  const attachmentLines = savedAttachmentPaths.map((p) => `[Attachment saved at: ${p}]`);
  const text = content.trim();
  const combined = [...attachmentLines, text].filter(Boolean).join("\n").trim();
  return combined || null;
}

async function sendAttachmentBatches(
  channel: { send: (options: MessageCreateOptions) => Promise<unknown> },
  files: ReadonlyArray<{ attachment: string; name: string }>,
  replyRef?: { messageReference: string; failIfNotExists: boolean },
): Promise<void> {
  for (let i = 0; i < files.length; i += DISCORD_MAX_FILES_PER_MESSAGE) {
    const batch = files.slice(i, i + DISCORD_MAX_FILES_PER_MESSAGE);
    await channel.send({
      files: batch,
      ...(i === 0 && replyRef ? { reply: replyRef } : {}),
    });
  }
}
