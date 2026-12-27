import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSilentLogger } from "../../src/adapters/outbound/logging/structured-logger.js";
import {
  CronScheduler,
  isValidCronExpression,
  matchesCron,
} from "../../src/core/app/cron-scheduler.js";
import { HarnessService } from "../../src/core/app/harness-service.js";
import type { Principal } from "../../src/core/domain/auth.js";
import type { OutgoingMessage, ReplyTarget } from "../../src/core/domain/message.js";
import { EXECUTION_MODES, type ExecutionMode, type SessionRecord } from "../../src/core/domain/session.js";
import type { ChannelPort, MessageHandler } from "../../src/core/ports/channel-port.js";
import type { SessionStorePort } from "../../src/core/ports/session-store-port.js";

class MemoryChannel implements ChannelPort {
  readonly sent: Array<{ target: ReplyTarget; message: OutgoingMessage }> = [];
  constructor(readonly id: string) {}
  async start(_onMessage: MessageHandler): Promise<void> {}
  async stop(): Promise<void> {}
  async sendMessage(target: ReplyTarget, message: OutgoingMessage): Promise<void> {
    this.sent.push({ target, message });
  }
}

class MemorySessionStore implements SessionStorePort {
  private readonly records = new Map<string, SessionRecord>();
  private readonly preferred = new Map<string, ExecutionMode>();
  async get(k: string) { return this.records.get(k) ?? null; }
  async save(r: SessionRecord) { this.records.set(r.threadKey, r); }
  async delete(k: string) { this.records.delete(k); }
  async list() { return Array.from(this.records.values()); }
  async getPreferredMode(id: string) { return this.preferred.get(id) ?? null; }
  async setPreferredMode(id: string, m: ExecutionMode) { this.preferred.set(id, m); }
}

describe("CronScheduler", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.map((d) => fs.rm(d, { recursive: true, force: true })));
    tempDirs.length = 0;
  });

  it("validates and matches 5-field cron expressions", () => {
    expect(isValidCronExpression("0 9 * * *")).toBe(true);
    expect(isValidCronExpression("*/15 8-18 * * 1-5")).toBe(true);
    expect(isValidCronExpression("0 0 1,15 * 0")).toBe(true);
    expect(isValidCronExpression("invalid")).toBe(false);
    expect(isValidCronExpression("60 * * * *")).toBe(false);
    expect(isValidCronExpression("*/0 * * * *")).toBe(false);

    // Local time Monday 2026-12-28 09:15
    const mon = new Date(2026, 11, 28, 9, 15, 0);
    expect(matchesCron("15 9 * * 1", mon)).toBe(true);
    expect(matchesCron("*/15 8-10 * * 1-5", mon)).toBe(true);
    expect(matchesCron("0 9 * * *", mon)).toBe(false);
  });

  it("persists jobs, prevents duplicate runs in the same minute, and isolates per-user removal", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-cron-"));
    tempDirs.push(dir);
    const cronPath = path.join(dir, "crons.json");

    const triggered: string[] = [];
    const scheduler = new CronScheduler(
      cronPath,
      async (job) => {
        triggered.push(`${job.id}:${job.prompt}`);
      },
      createSilentLogger(),
    );

    const job = await scheduler.add({
      ownerId: "david",
      threadKey: "david:discord:ch-1",
      target: { channel: "discord", threadId: "ch-1" },
      cronExpr: "30 14 * * *",
      prompt: "Check repo",
      workspaceDir: dir,
      executionMode: "bypass",
    });

    const atMatch = new Date(2026, 11, 26, 14, 30, 5);
    expect(await scheduler.tick(atMatch)).toBe(1);
    expect(await scheduler.tick(new Date(2026, 11, 26, 14, 30, 45))).toBe(0);
    expect(triggered).toEqual([`${job.id}:Check repo`]);

    // Other user cannot remove David's job
    expect(await scheduler.remove("guest", job.id)).toBe(false);
    expect((await scheduler.list("david")).length).toBe(1);

    // Reload from disk preserves job
    const reloaded = new CronScheduler(cronPath, async () => {}, createSilentLogger());
    expect((await reloaded.list("david")).length).toBe(1);
    expect(await reloaded.remove("david", job.id)).toBe(true);
    expect((await reloaded.list("david")).length).toBe(0);
  });

  it("supports /cron add, /cron list, and /cron rm end-to-end inside HarnessService", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-cron-e2e-"));
    tempDirs.push(dir);
    const cronPath = path.join(dir, "crons.json");

    const discord = new MemoryChannel("discord");
    const principal: Principal = {
      id: "david",
      workspaceDir: dir,
      allowedWorkspaces: [dir],
      allowedModes: EXECUTION_MODES,
      defaultMode: "bypass",
    };

    const harness = new HarnessService({
      channels: [discord],
      agent: {
        name: "mock-agy",
        async run(input) {
          return { conversationId: "conv-cron", text: `Ran: ${input.prompt}` };
        },
      },
      sessionStore: new MemorySessionStore(),
      authPolicy: { authorize: () => principal },
      defaultExecutionMode: "bypass",
      cronStorePath: cronPath,
      logger: createSilentLogger(),
    });

    await harness.handleMessage({
      id: "m1",
      target: { channel: "discord", threadId: "ch-99" },
      senderId: "5224",
      text: "/cron add */5 * * * * Ping status",
      receivedAt: new Date(),
    });

    expect(discord.sent[0]?.message.text).toContain("Scheduled cron job");
    const idMatch = /`([a-f0-9-]+)`/.exec(discord.sent[0]!.message.text);
    expect(idMatch).not.toBeNull();

    await harness.handleMessage({
      id: "m2",
      target: { channel: "discord", threadId: "ch-99" },
      senderId: "5224",
      text: "/cron list",
      receivedAt: new Date(),
    });
    expect(discord.sent[1]?.message.text).toContain("Ping status");

    await harness.handleMessage({
      id: "m3",
      target: { channel: "discord", threadId: "ch-99" },
      senderId: "5224",
      text: `/cron pause ${idMatch![1]}`,
      receivedAt: new Date(),
    });
    expect(discord.sent[2]?.message.text).toContain("Paused cron job");

    await harness.handleMessage({
      id: "m4",
      target: { channel: "discord", threadId: "ch-99" },
      senderId: "5224",
      text: "/cron list",
      receivedAt: new Date(),
    });
    expect(discord.sent[3]?.message.text).toContain("[PAUSED]");

    await harness.handleMessage({
      id: "m5",
      target: { channel: "discord", threadId: "ch-99" },
      senderId: "5224",
      text: `/cron resume ${idMatch![1]}`,
      receivedAt: new Date(),
    });
    expect(discord.sent[4]?.message.text).toContain("Resumed cron job");

    await harness.handleMessage({
      id: "m6",
      target: { channel: "discord", threadId: "ch-99" },
      senderId: "5224",
      text: `/cron rm ${idMatch![1]}`,
      receivedAt: new Date(),
    });
    expect(discord.sent[5]?.message.text).toContain("Removed cron job");
  });

  it("skips paused jobs during tick until resumed", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-cron-pause-"));
    tempDirs.push(dir);
    const cronPath = path.join(dir, "crons.json");

    const triggered: string[] = [];
    const scheduler = new CronScheduler(
      cronPath,
      async (job) => {
        triggered.push(job.id);
      },
      createSilentLogger(),
    );

    const job = await scheduler.add({
      ownerId: "david",
      threadKey: "david:telegram:c1",
      target: { channel: "telegram", threadId: "c1" },
      cronExpr: "* * * * *",
      prompt: "Ping",
      workspaceDir: dir,
      executionMode: "accept-edits",
    });

    expect(await scheduler.setPaused("other", job.id, true)).toBe(false);
    expect(await scheduler.setPaused("david", job.id, true)).toBe(true);
    expect(await scheduler.tick(new Date(2026, 11, 26, 14, 31, 0))).toBe(0);
    expect(triggered).toEqual([]);

    expect(await scheduler.setPaused("david", job.id, false)).toBe(true);
    expect(await scheduler.tick(new Date(2026, 11, 26, 14, 32, 0))).toBe(1);
    expect(triggered).toEqual([job.id]);
  });
});
