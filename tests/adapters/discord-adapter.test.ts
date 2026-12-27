import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IncomingMessage } from "../../src/core/domain/message.js";

const mockSend = vi.fn();
const mockSendTyping = vi.fn();
const mockChannelsFetch = vi.fn();
const mockLogin = vi.fn();
const mockDestroy = vi.fn();

class FakeDiscordClient extends EventEmitter {
  user: { id: string; tag: string } | null = { id: "bot-999", tag: "AgyBot#0001" };
  channels = { fetch: mockChannelsFetch };
  login = mockLogin;
  destroy = mockDestroy;
}

let activeClient: FakeDiscordClient;

vi.mock("discord.js", () => ({
  Client: vi.fn().mockImplementation(function () {
    activeClient = new FakeDiscordClient();
    return activeClient;
  }),
  Events: {
    ClientReady: "ready",
    MessageCreate: "messageCreate",
    Error: "error",
    Warn: "warn",
  },
  GatewayIntentBits: {
    Guilds: 1,
    GuildMessages: 2,
    DirectMessages: 4,
    MessageContent: 8,
  },
  Partials: {
    Channel: 0,
    Message: 1,
  },
}));

import {
  buildDiscordPrompt,
  chunkDiscordMessage,
  DiscordAdapter,
  stripDiscordBotMention,
} from "../../src/adapters/inbound/discord/discord-adapter.js";

describe("discord-adapter", () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    mockSend.mockReset().mockResolvedValue(undefined);
    mockSendTyping.mockReset().mockResolvedValue(undefined);
    mockChannelsFetch.mockReset().mockResolvedValue({
      isTextBased: () => true,
      send: mockSend,
      sendTyping: mockSendTyping,
    });
    mockLogin.mockReset().mockImplementation(async () => {
      activeClient.emit("ready", activeClient);
      return "token";
    });
    mockDestroy.mockReset().mockResolvedValue(undefined);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await Promise.all(tempDirs.map((d) => fs.rm(d, { recursive: true, force: true })));
    tempDirs.length = 0;
  });

  it("chunks long messages within Discord's 2000-char limit", () => {
    const long = Array.from({ length: 120 }, (_, i) => `Line ${i}: ${"x".repeat(30)}`).join("\n");
    const chunks = chunkDiscordMessage(long);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(2000);
    }
  });

  it("strips leading bot mentions and formats attachment prompts", () => {
    expect(stripDiscordBotMention("<@bot-999> /status", "bot-999")).toBe("/status");
    expect(stripDiscordBotMention("<@!bot-999>   hello world", "bot-999")).toBe("hello world");
    expect(stripDiscordBotMention("ping <@bot-999>", "bot-999")).toBe("ping <@bot-999>");

    expect(buildDiscordPrompt("", [])).toBeNull();
    expect(buildDiscordPrompt("check this", ["/tmp/a.png"])).toBe(
      "[Attachment saved at: /tmp/a.png]\ncheck this",
    );
  });

  it("dispatches inbound messages (ignoring bots), downloads attachments, and chunks replies", async () => {
    const attDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-discord-test-"));
    tempDirs.push(attDir);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        arrayBuffer: async () => Buffer.from("hello-discord-file", "utf8"),
      }),
    );

    const adapter = new DiscordAdapter({
      token: "discord-token",
      attachmentsDir: attDir,
    });

    const received: IncomingMessage[] = [];
    await adapter.start(async (msg) => {
      received.push(msg);
    });

    // Bot message is ignored
    activeClient.emit("messageCreate", {
      id: "m-bot",
      channelId: "ch-1",
      content: "ignore me",
      author: { id: "bot-999", bot: true, username: "AgyBot" },
      attachments: new Map(),
      createdAt: new Date("2026-12-26T14:00:00Z"),
    });

    // Human message with mention and attachment
    activeClient.emit("messageCreate", {
      id: "m-user",
      channelId: "ch-1",
      content: "<@!bot-999> Analiza este log",
      author: { id: "1234567890", bot: false, username: "david", globalName: "David" },
      attachments: new Map([
        [
          "att-1",
          {
            url: "https://cdn.discordapp.com/attachments/1/2/error.log",
            name: "error.log",
          },
        ],
      ]),
      createdAt: new Date("2026-12-26T14:01:00Z"),
    });

    await new Promise((r) => setTimeout(r, 20));

    expect(received).toHaveLength(1);
    expect(received[0]?.target).toEqual({
      channel: "discord",
      threadId: "ch-1",
      replyToMessageId: "m-user",
    });
    expect(received[0]?.senderId).toBe("1234567890");
    expect(received[0]?.senderName).toBe("David");
    expect(received[0]?.text).toBe("Analiza este log");
    const resolvedText = (await received[0]?.resolveText?.()) ?? "";
    expect(resolvedText).toContain("[Attachment saved at:");
    expect(resolvedText).toContain("Analiza este log");

    const savedPathLine = resolvedText.split("\n")[0]!;
    const savedPath = savedPathLine.replace("[Attachment saved at: ", "").replace(/\]$/, "");
    expect(await fs.readFile(savedPath, "utf8")).toBe("hello-discord-file");

    await adapter.sendTyping(received[0]!.target);
    expect(mockSendTyping).toHaveBeenCalledTimes(1);

    const outFile = path.join(attDir, "reply.txt");
    await fs.writeFile(outFile, "reply-bytes", "utf8");
    const longReply = "A".repeat(2500);
    await adapter.sendMessage(received[0]!.target, {
      text: longReply,
      parseMode: "markdown",
      attachments: [{ path: outFile }],
    });

    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(mockSend.mock.calls[0]?.[0]).toMatchObject({
      reply: { messageReference: "m-user", failIfNotExists: false },
    });
    expect(mockSend.mock.calls[1]?.[0]).toMatchObject({
      files: [{ attachment: outFile, name: "reply.txt" }],
    });

    await adapter.stop();
    expect(mockDestroy).toHaveBeenCalledTimes(1);
  });
});
