import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createSilentLogger } from "../../src/adapters/outbound/logging/structured-logger.js";
import { HarnessService } from "../../src/core/app/harness-service.js";
import type { Principal } from "../../src/core/domain/auth.js";
import { AgentSessionUnrecoverableError } from "../../src/core/domain/errors.js";
import type { IncomingMessage, OutgoingMessage, ReplyTarget } from "../../src/core/domain/message.js";
import { EXECUTION_MODES, type ExecutionMode, type SessionRecord } from "../../src/core/domain/session.js";
import type { AgentPort, AgentRunInput, AgentRunOutput } from "../../src/core/ports/agent-port.js";
import type { AuthPolicyPort } from "../../src/core/ports/auth-port.js";
import type { ChannelPort, MessageHandler } from "../../src/core/ports/channel-port.js";
import type { SessionStorePort } from "../../src/core/ports/session-store-port.js";

class MemoryChannel implements ChannelPort {
  readonly sent: Array<{ target: ReplyTarget; message: OutgoingMessage }> = [];
  typingCalls = 0;

  constructor(readonly id: string) {}

  async start(_onMessage: MessageHandler): Promise<void> {}
  async stop(): Promise<void> {}
  async sendTyping(_target: ReplyTarget): Promise<void> {
    this.typingCalls += 1;
  }
  async sendMessage(target: ReplyTarget, message: OutgoingMessage): Promise<void> {
    this.sent.push({ target, message });
  }
}

class MemorySessionStore implements SessionStorePort {
  private readonly records = new Map<string, SessionRecord>();
  private readonly preferredModes = new Map<string, ExecutionMode>();

  async get(threadKey: string): Promise<SessionRecord | null> {
    return this.records.get(threadKey) ?? null;
  }
  async save(record: SessionRecord): Promise<void> {
    this.records.set(record.threadKey, record);
  }
  async delete(threadKey: string): Promise<void> {
    this.records.delete(threadKey);
  }
  async list(): Promise<readonly SessionRecord[]> {
    return Array.from(this.records.values());
  }
  async getPreferredMode(ownerId: string): Promise<ExecutionMode | null> {
    return this.preferredModes.get(ownerId) ?? null;
  }
  async setPreferredMode(ownerId: string, mode: ExecutionMode): Promise<void> {
    this.preferredModes.set(ownerId, mode);
  }
}

const OWNER_PRINCIPAL: Principal = {
  id: "owner",
  workspaceDir: "/repo/owner",
  allowedModes: EXECUTION_MODES,
};

const ALLOW_ALL_OWNER: AuthPolicyPort = {
  authorize: () => OWNER_PRINCIPAL,
};

function makeMessage(
  channel: string,
  threadId: string,
  senderId: string,
  text: string,
): IncomingMessage {
  return {
    id: "msg-1",
    target: { channel, threadId, replyToMessageId: "msg-1" },
    senderId,
    text,
    receivedAt: new Date("2026-01-01T00:00:00Z"),
  };
}

describe("HarnessService", () => {
  it("rejects unauthorized senders without calling the agent", async () => {
    const telegram = new MemoryChannel("telegram");
    const calls: AgentRunInput[] = [];
    const agent: AgentPort = {
      name: "mock-agy",
      async run(input) {
        calls.push(input);
        return { conversationId: "conv-1", text: "ok" };
      },
    };
    const authPolicy: AuthPolicyPort = {
      authorize: (msg) => (msg.senderId === "allowed-user" ? OWNER_PRINCIPAL : null),
    };

    const harness = new HarnessService({
      channels: [telegram],
      agent,
      sessionStore: new MemorySessionStore(),
      authPolicy,
      defaultExecutionMode: "accept-edits",
      logger: createSilentLogger(),
    });

    await harness.handleMessage(makeMessage("telegram", "chat-1", "intruder", "delete all files"));
    expect(calls).toHaveLength(0);
    expect(telegram.sent).toHaveLength(0);
  });

  it("replies strictly on the originating channel and thread and preserves conversationId", async () => {
    const telegram = new MemoryChannel("telegram");
    const discord = new MemoryChannel("discord");
    const seenInputs: AgentRunInput[] = [];

    const agent: AgentPort = {
      name: "mock-agy",
      async run(input): Promise<AgentRunOutput> {
        seenInputs.push(input);
        return {
          conversationId: input.conversationId ?? "conv-tg-1",
          text: `Echo: ${input.prompt}`,
        };
      },
    };

    const harness = new HarnessService({
      channels: [telegram, discord],
      agent,
      sessionStore: new MemorySessionStore(),
      authPolicy: ALLOW_ALL_OWNER,
      defaultExecutionMode: "accept-edits",
      logger: createSilentLogger(),
    });

    await harness.handleMessage(makeMessage("telegram", "42:7", "u1", "hello"));
    await harness.handleMessage(makeMessage("telegram", "42:7", "u1", "follow up"));

    expect(discord.sent).toHaveLength(0);
    expect(telegram.sent).toHaveLength(2);
    expect(telegram.sent[0]?.target.threadId).toBe("42:7");
    expect(telegram.sent[1]?.message.text).toBe("Echo: follow up");
    expect(seenInputs[0]?.conversationId).toBeUndefined();
    expect(seenInputs[1]?.conversationId).toBe("conv-tg-1");
  });

  it("switches executionMode via /mode yolo and preserves it across /new", async () => {
    const telegram = new MemoryChannel("telegram");
    const seenModes: string[] = [];

    const agent: AgentPort = {
      name: "mock-agy",
      async run(input) {
        seenModes.push(input.executionMode);
        return { conversationId: `conv-${seenModes.length}`, text: "done" };
      },
    };

    const harness = new HarnessService({
      channels: [telegram],
      agent,
      sessionStore: new MemorySessionStore(),
      authPolicy: ALLOW_ALL_OWNER,
      defaultExecutionMode: "accept-edits",
      logger: createSilentLogger(),
    });

    await harness.handleMessage(makeMessage("telegram", "chat-9", "u1", "/mode yolo"));
    await harness.handleMessage(makeMessage("telegram", "chat-9", "u1", "run build"));
    await harness.handleMessage(makeMessage("telegram", "chat-9", "u1", "/new"));
    await harness.handleMessage(makeMessage("telegram", "chat-9", "u1", "second task"));

    expect(telegram.sent[0]?.message.text).toContain("--dangerously-skip-permissions");
    expect(seenModes).toEqual(["bypass", "bypass"]);
  });

  it("explains blocked headless permissions clearly when deniedActions occur", async () => {
    const telegram = new MemoryChannel("telegram");
    const agent: AgentPort = {
      name: "mock-agy",
      async run() {
        return {
          conversationId: "conv-denied",
          text: "",
          deniedActions: [{ action: "command", displayName: "RunCommand" }],
        };
      },
    };

    const harness = new HarnessService({
      channels: [telegram],
      agent,
      sessionStore: new MemorySessionStore(),
      authPolicy: ALLOW_ALL_OWNER,
      defaultExecutionMode: "accept-edits",
      logger: createSilentLogger(),
    });

    await harness.handleMessage(makeMessage("telegram", "chat-3", "u1", "what CPU is this?"));

    expect(telegram.sent[0]?.message.text).toContain("RunCommand (command)");
    expect(telegram.sent[0]?.message.text).toContain("/mode yolo");
  });

  it("isolates principals, enforces allowedModes, and blocks cross-user /session attach", async () => {
    const telegram = new MemoryChannel("telegram");
    const store = new MemorySessionStore();
    const guestPrincipal: Principal = {
      id: "guest",
      workspaceDir: "/repo/guest",
      allowedModes: ["plan", "accept-edits"],
      defaultMode: "plan",
    };

    const authPolicy: AuthPolicyPort = {
      authorize: (msg) => (msg.senderId === "u-owner" ? OWNER_PRINCIPAL : guestPrincipal),
    };

    const seenWorkspaces: string[] = [];
    const agent: AgentPort = {
      name: "mock-agy",
      async run(input) {
        seenWorkspaces.push(input.workspaceDir);
        return { conversationId: `conv-${input.workspaceDir}`, text: "ok" };
      },
    };

    const harness = new HarnessService({
      channels: [telegram],
      agent,
      sessionStore: store,
      authPolicy,
      defaultExecutionMode: "accept-edits",
      logger: createSilentLogger(),
    });

    await harness.handleMessage(makeMessage("telegram", "shared-chat", "u-owner", "hi"));
    await harness.handleMessage(makeMessage("telegram", "shared-chat", "u-guest", "/mode yolo"));
    await harness.handleMessage(
      makeMessage("telegram", "shared-chat", "u-guest", "/session conv-/repo/owner"),
    );
    await harness.handleMessage(makeMessage("telegram", "shared-chat", "u-guest", "hi"));

    expect(telegram.sent[1]?.message.text).toContain("not permitted");
    expect(telegram.sent[2]?.message.text).toContain("Access denied");
    expect(seenWorkspaces).toEqual(["/repo/owner", "/repo/guest"]);
  });

  it("recovers automatically when an existing session is unrecoverable", async () => {
    const telegram = new MemoryChannel("telegram");
    const store = new MemorySessionStore();
    await store.save({
      threadKey: "owner:telegram:chat-5",
      ownerId: "owner",
      conversationId: "stale-conv",
      executionMode: "accept-edits",
      workspaceDir: "/repo/owner",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    });

    const attempts: Array<string | undefined> = [];
    const agent: AgentPort = {
      name: "mock-agy",
      async run(input) {
        attempts.push(input.conversationId);
        if (input.conversationId === "stale-conv") {
          throw new AgentSessionUnrecoverableError("conversation not found");
        }
        return { conversationId: "fresh-conv", text: "recovered answer" };
      },
    };

    const harness = new HarnessService({
      channels: [telegram],
      agent,
      sessionStore: store,
      authPolicy: ALLOW_ALL_OWNER,
      defaultExecutionMode: "accept-edits",
      logger: createSilentLogger(),
    });

    await harness.handleMessage(makeMessage("telegram", "chat-5", "u1", "hi again"));

    expect(attempts).toEqual(["stale-conv", undefined]);
    expect(telegram.sent[0]?.message.text).toContain("recovered answer");
    expect((await store.get("owner:telegram:chat-5"))?.conversationId).toBe("fresh-conv");
  });

  it("aborts an active run when /cancel arrives", async () => {
    const telegram = new MemoryChannel("telegram");
    let aborted = false;

    const agent: AgentPort = {
      name: "mock-agy",
      run(input) {
        return new Promise((_resolve, reject) => {
          input.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        });
      },
    };

    const harness = new HarnessService({
      channels: [telegram],
      agent,
      sessionStore: new MemorySessionStore(),
      authPolicy: ALLOW_ALL_OWNER,
      defaultExecutionMode: "accept-edits",
      logger: createSilentLogger(),
    });

    const inFlight = harness.handleMessage(makeMessage("telegram", "chat-7", "u1", "long task"));
    await new Promise((r) => setTimeout(r, 10));
    await harness.handleMessage(makeMessage("telegram", "chat-7", "u1", "/cancel"));
    await inFlight;

    expect(aborted).toBe(true);
    expect(telegram.sent.some((item) => item.message.text.includes("Cancelling"))).toBe(true);
  });

  it("supports /model and sandboxed /workspace commands", async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-harness-ws-"));
    const subDir = path.join(rootDir, "subproject");
    await fs.mkdir(subDir, { recursive: true });

    try {
      const telegram = new MemoryChannel("telegram");
      const store = new MemorySessionStore();
      const seenInputs: AgentRunInput[] = [];
      const scopedPrincipal: Principal = {
        id: "owner",
        workspaceDir: rootDir,
        allowedWorkspaces: [rootDir],
        allowedModes: EXECUTION_MODES,
      };

      const agent: AgentPort = {
        name: "mock-agy",
        async run(input) {
          seenInputs.push(input);
          return { conversationId: `conv-${seenInputs.length}`, text: "ok" };
        },
      };

      const harness = new HarnessService({
        channels: [telegram],
        agent,
        sessionStore: store,
        authPolicy: { authorize: () => scopedPrincipal },
        defaultExecutionMode: "accept-edits",
        logger: createSilentLogger(),
      });

      await harness.handleMessage(makeMessage("telegram", "c1", "u1", "/model gemini-4-argon-high"));
      await harness.handleMessage(makeMessage("telegram", "c1", "u1", "first"));
      await harness.handleMessage(makeMessage("telegram", "c1", "u1", "/workspace ../outside"));
      await harness.handleMessage(makeMessage("telegram", "c1", "u1", "/workspace subproject"));
      await harness.handleMessage(makeMessage("telegram", "c1", "u1", "second"));

      expect(telegram.sent[2]?.message.text).toContain("Access denied");
      expect(telegram.sent[3]?.message.text).toContain("Workspace switched");
      expect(seenInputs[0]?.model).toBe("gemini-4-argon-high");
      expect(seenInputs[1]?.workspaceDir).toBe(subDir);
      expect(seenInputs[1]?.conversationId).toBeUndefined();
    } finally {
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  });

  it("retries channel start on transient failure and delivers outbound [[send_file:...]] attachments", async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-harness-out-"));
    const artifact = path.join(rootDir, "chart.png");
    await fs.writeFile(artifact, "pngdata", "utf8");

    try {
      let startAttempts = 0;
      const flakyTelegram = new (class extends MemoryChannel {
        override async start(onMessage: MessageHandler): Promise<void> {
          startAttempts += 1;
          if (startAttempts === 1) {
            throw new Error("ECONNRESET");
          }
          await super.start(onMessage);
        }
      })("telegram");

      const agent: AgentPort = {
        name: "mock-agy",
        async run() {
          return {
            conversationId: "conv-att",
            text: `Generated chart.\n[[send_file:${artifact}]]`,
          };
        },
      };

      const harness = new HarnessService({
        channels: [flakyTelegram],
        agent,
        sessionStore: new MemorySessionStore(),
        authPolicy: {
          authorize: () => ({
            id: "owner",
            workspaceDir: rootDir,
            allowedWorkspaces: [rootDir],
            allowedModes: EXECUTION_MODES,
          }),
        },
        defaultExecutionMode: "accept-edits",
        startRetries: 2,
        startRetryDelayMs: 5,
        logger: createSilentLogger(),
      });

      await harness.start();
      await harness.handleMessage(makeMessage("telegram", "c2", "u1", "send chart"));

      expect(startAttempts).toBe(2);
      expect(flakyTelegram.sent[0]?.message.text).toBe("Generated chart.");
      expect(flakyTelegram.sent[0]?.message.attachments).toEqual([{ path: artifact }]);
    } finally {
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  });

  it("preserves gmail metadata (to, subject, references) when replying on the email channel", async () => {
    const gmail = new MemoryChannel("gmail");
    const agent: AgentPort = {
      name: "mock-agy",
      async run() {
        return { conversationId: "conv-mail-1", text: "Email reply body" };
      },
    };

    const harness = new HarnessService({
      channels: [gmail],
      agent,
      sessionStore: new MemorySessionStore(),
      authPolicy: ALLOW_ALL_OWNER,
      defaultExecutionMode: "accept-edits",
      logger: createSilentLogger(),
    });

    await harness.handleMessage({
      id: "<m1@gmail.com>",
      target: {
        channel: "gmail",
        threadId: "m1@gmail.com",
        replyToMessageId: "<m1@gmail.com>",
        metadata: {
          to: "david@example.com",
          subject: "Server health",
          references: "<m1@gmail.com>",
        },
      },
      senderId: "david@example.com",
      text: "Check status",
      receivedAt: new Date("2026-01-01T00:00:00Z"),
    });

    expect(gmail.sent).toHaveLength(1);
    expect(gmail.sent[0]?.target.metadata).toEqual({
      to: "david@example.com",
      subject: "Server health",
      references: "<m1@gmail.com>",
    });
    expect(gmail.sent[0]?.target.replyToMessageId).toBe("<m1@gmail.com>");
    expect(gmail.sent[0]?.message.text).toBe("Email reply body");
  });

  it("remembers /mode per user across brand-new email threads without affecting other tenants", async () => {
    const gmail = new MemoryChannel("gmail");
    const store = new MemorySessionStore();
    const seen: Array<{ workspaceDir: string; mode: string }> = [];

    const guestPrincipal: Principal = {
      id: "araceli",
      workspaceDir: "/repo/araceli",
      allowedModes: ["plan", "accept-edits"],
      defaultMode: "accept-edits",
    };

    const agent: AgentPort = {
      name: "mock-agy",
      async run(input) {
        seen.push({ workspaceDir: input.workspaceDir, mode: input.executionMode });
        return { conversationId: `conv-${seen.length}`, text: "ok" };
      },
    };

    const harness = new HarnessService({
      channels: [gmail],
      agent,
      sessionStore: store,
      authPolicy: {
        authorize: (m) => (m.senderId === "david@example.com" ? OWNER_PRINCIPAL : guestPrincipal),
      },
      defaultExecutionMode: "accept-edits",
      logger: createSilentLogger(),
    });

    await harness.handleMessage(makeMessage("gmail", "thread-1", "david@example.com", "/mode yolo"));
    await harness.handleMessage(makeMessage("gmail", "thread-2", "david@example.com", "new email"));
    await harness.handleMessage(makeMessage("gmail", "thread-3", "araceli@example.com", "hi"));

    expect(seen).toEqual([
      { workspaceDir: "/repo/owner", mode: "bypass" },
      { workspaceDir: "/repo/araceli", mode: "accept-edits" },
    ]);
  });

  it("executes multi-line slash commands and runs the trailing prompt in the same turn", async () => {
    const gmail = new MemoryChannel("gmail");
    const store = new MemorySessionStore();
    const calls: AgentRunInput[] = [];

    const agent: AgentPort = {
      name: "mock-agy",
      async run(input) {
        calls.push(input);
        return {
          conversationId: input.conversationId ?? `conv-${calls.length}`,
          text: `Executed: ${input.prompt}`,
        };
      },
    };

    const restrictedGuest: Principal = {
      id: "guest",
      workspaceDir: "/repo/guest",
      allowedModes: ["plan", "accept-edits"],
      defaultMode: "accept-edits",
    };

    const harness = new HarnessService({
      channels: [gmail],
      agent,
      sessionStore: store,
      authPolicy: {
        authorize: (m) => (m.senderId === "david@example.com" ? OWNER_PRINCIPAL : restrictedGuest),
      },
      defaultExecutionMode: "accept-edits",
      logger: createSilentLogger(),
    });

    await harness.handleMessage(
      makeMessage("gmail", "gm-100", "david@example.com", "/mode yolo\nHaz un escaneo del PC"),
    );
    await harness.handleMessage(
      makeMessage("gmail", "gm-100", "david@example.com", "Sigue con el paso 2"),
    );
    await harness.handleMessage(
      makeMessage("gmail", "gm-100", "david@example.com", "/new\nEmpieza limpio"),
    );
    await harness.handleMessage(
      makeMessage("gmail", "gm-200", "guest@example.com", "/mode yolo\nNo deberia correr"),
    );

    expect(calls).toHaveLength(3);
    expect(calls[0]?.executionMode).toBe("bypass");
    expect(calls[0]?.prompt).toContain("Haz un escaneo del PC");
    expect(calls[0]?.prompt).not.toContain("/mode");
    expect(calls[1]?.conversationId).toBe("conv-1");
    expect(calls[2]?.conversationId).toBeUndefined();
    expect(gmail.sent[0]?.message.text).toContain("Execution mode saved");
    expect(gmail.sent[0]?.message.text).toContain("Executed: Haz un escaneo del PC");
    expect(gmail.sent[3]?.message.text).toContain("not permitted");
  });

  it("skips lazy resolveText for unauthorized senders and isolates thread attachments", async () => {
    const attachRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agy-harness-att-iso-"));
    try {
      const otherThreadDir = path.join(attachRoot, "telegram-other");
      await fs.mkdir(otherThreadDir, { recursive: true });
      const foreignFile = path.join(otherThreadDir, "secret.txt");
      await fs.writeFile(foreignFile, "top-secret", "utf8");

      const telegram = new MemoryChannel("telegram");
      let resolvedUnauthorized = false;
      const agent: AgentPort = {
        name: "mock-agy",
        async run() {
          return {
            conversationId: "conv-iso",
            text: `Done.\n[[send_file:${foreignFile}]]`,
          };
        },
      };

      const harness = new HarnessService({
        channels: [telegram],
        agent,
        sessionStore: new MemorySessionStore(),
        authPolicy: {
          authorize: (m) => (m.senderId === "allowed" ? OWNER_PRINCIPAL : null),
        },
        defaultExecutionMode: "accept-edits",
        attachmentsDir: attachRoot,
        logger: createSilentLogger(),
      });

      await harness.handleMessage({
        id: "m-unauth",
        target: { channel: "telegram", threadId: "mine" },
        senderId: "stranger",
        text: "",
        resolveText: async () => {
          resolvedUnauthorized = true;
          return "should not resolve";
        },
        receivedAt: new Date(),
      });
      expect(resolvedUnauthorized).toBe(false);

      await harness.handleMessage(makeMessage("telegram", "mine", "allowed", "send foreign"));
      expect(telegram.sent[0]?.message.attachments).toBeUndefined();
      expect(telegram.sent[0]?.message.text).toContain("Skipped unavailable or restricted attachment");
    } finally {
      await fs.rm(attachRoot, { recursive: true, force: true });
    }
  });

  it("respects saved per-user /mode when starting a thread via /model", async () => {
    const telegram = new MemoryChannel("telegram");
    const store = new MemorySessionStore();
    const seenModes: string[] = [];
    const agent: AgentPort = {
      name: "mock-agy",
      async run(input) {
        seenModes.push(input.executionMode);
        return { conversationId: "conv-m", text: "ok" };
      },
    };

    const harness = new HarnessService({
      channels: [telegram],
      agent,
      sessionStore: store,
      authPolicy: ALLOW_ALL_OWNER,
      defaultExecutionMode: "bypass",
      logger: createSilentLogger(),
    });

    await harness.handleMessage(makeMessage("telegram", "t1", "u1", "/mode plan"));
    await harness.handleMessage(makeMessage("telegram", "t2", "u1", "/model gemini-4-argon-high\nhi"));
    expect(seenModes).toEqual(["plan"]);
  });

  it("resolves live principal for cron jobs and skips revoked users", async () => {
    const cronDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-harness-cron-sec-"));
    try {
      const telegram = new MemoryChannel("telegram");
      const store = new MemorySessionStore();
      const cronPath = path.join(cronDir, "crons.json");
      let activeUser: Principal | null = {
        id: "tenant",
        workspaceDir: cronDir,
        allowedWorkspaces: [cronDir],
        allowedModes: ["plan", "accept-edits"],
        agyHome: path.join(cronDir, "tenant-home"),
      };
      const seenInputs: AgentRunInput[] = [];

      const agent: AgentPort = {
        name: "mock-agy",
        async run(input) {
          seenInputs.push(input);
          return { conversationId: "c-cron", text: "ran" };
        },
      };

      const harness = new HarnessService({
        channels: [telegram],
        agent,
        sessionStore: store,
        authPolicy: {
          authorize: () => activeUser,
          getPrincipalById: (id) => (id === "tenant" ? activeUser : null),
        },
        defaultExecutionMode: "accept-edits",
        cronStorePath: cronPath,
        cronTickIntervalMs: 60_000,
        logger: createSilentLogger(),
      });

      await harness.handleMessage(
        makeMessage("telegram", "chat-c", "u-t", "/cron add * * * * * check status"),
      );

      // Trigger cron via internal scheduler tick
      const scheduler = (harness as unknown as { cronScheduler: { tick: (d?: Date) => Promise<number> } })
        .cronScheduler;
      await scheduler.tick(new Date(Date.now() + 60_000));
      await new Promise((r) => setTimeout(r, 20));
      expect(seenInputs).toHaveLength(1);
      expect(seenInputs[0]?.agyHome).toBe(path.join(cronDir, "tenant-home"));

      // Revoke user and ensure subsequent cron tick skips execution
      activeUser = null;
      await scheduler.tick(new Date(Date.now() + 120_000));
      await new Promise((r) => setTimeout(r, 20));
      expect(seenInputs).toHaveLength(1);
    } finally {
      await fs.rm(cronDir, { recursive: true, force: true });
    }
  });

  it("enforces admin-only /logs and returns the requested tail lines", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-harness-logs-"));
    try {
      const logFilePath = path.join(dir, "harness.log");
      await fs.writeFile(logFilePath, "line-1\nline-2\nline-3\nline-4\n", "utf8");

      const telegram = new MemoryChannel("telegram");
      let currentRole: "guest" | "admin" = "guest";

      const harness = new HarnessService({
        channels: [telegram],
        agent: {
          name: "mock-agy",
          async run() {
            return { conversationId: "c1", text: "ok" };
          },
        },
        sessionStore: new MemorySessionStore(),
        authPolicy: {
          authorize: () =>
            currentRole === "guest"
              ? { id: "guest", workspaceDir: dir, allowedModes: ["plan"] }
              : { id: "admin", workspaceDir: dir, allowedModes: EXECUTION_MODES },
        },
        defaultExecutionMode: "accept-edits",
        logFilePath,
        logger: createSilentLogger(),
      });

      await harness.handleMessage(makeMessage("telegram", "c1", "u1", "/logs 2"));
      expect(telegram.sent[0]?.message.text).toContain("Access denied");

      currentRole = "admin";
      await harness.handleMessage(makeMessage("telegram", "c1", "u2", "/logs 2"));
      expect(telegram.sent[1]?.message.text).toContain("line-3\nline-4");
      expect(telegram.sent[1]?.message.text).not.toContain("line-1");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("clamps stale session workspaceDir when principal allowedWorkspaces shrinks", async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-harness-clamp-"));
    const mainWs = path.join(rootDir, "main");
    const revokedWs = path.join(rootDir, "revoked");
    await fs.mkdir(mainWs, { recursive: true });
    await fs.mkdir(revokedWs, { recursive: true });

    try {
      const telegram = new MemoryChannel("telegram");
      const store = new MemorySessionStore();
      await store.save({
        threadKey: "tenant:telegram:chat-1",
        ownerId: "tenant",
        conversationId: "old-conv-revoked",
        executionMode: "accept-edits",
        workspaceDir: revokedWs,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const seenInputs: AgentRunInput[] = [];
      const harness = new HarnessService({
        channels: [telegram],
        agent: {
          name: "mock-agy",
          async run(input) {
            seenInputs.push(input);
            return { conversationId: "new-conv-main", text: "ok" };
          },
        },
        sessionStore: store,
        authPolicy: {
          authorize: () => ({
            id: "tenant",
            workspaceDir: mainWs,
            allowedWorkspaces: [mainWs],
            allowedModes: EXECUTION_MODES,
          }),
        },
        defaultExecutionMode: "accept-edits",
        logger: createSilentLogger(),
      });

      await harness.handleMessage(makeMessage("telegram", "chat-1", "u1", "hello"));
      expect(seenInputs).toHaveLength(1);
      expect(seenInputs[0]?.workspaceDir).toBe(mainWs);
      expect(seenInputs[0]?.conversationId).toBeUndefined();
    } finally {
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  });

  it("reads /logs tail cleanly past 64KB and prunes old attachments on HarnessService.start", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-harness-tail-prune-"));
    try {
      const logFilePath = path.join(dir, "big.log");
      const attachmentsDir = path.join(dir, "attachments");
      const staleDir = path.join(attachmentsDir, "whatsapp-thread1");
      await fs.mkdir(staleDir, { recursive: true });
      const staleFile = path.join(staleDir, "old.png");
      await fs.writeFile(staleFile, "stale", "utf8");
      const oldDate = new Date(Date.now() - 10_000);
      await fs.utimes(staleFile, oldDate, oldDate);

      const bigLines = Array.from({ length: 1200 }, (_, i) => `entry-${String(i).padStart(4, "0")}-${"x".repeat(64)}`);
      await fs.writeFile(logFilePath, `${bigLines.join("\n")}\n`, "utf8");

      const whatsapp = new MemoryChannel("whatsapp");
      const harness = new HarnessService({
        channels: [whatsapp],
        agent: {
          name: "mock-agy",
          async run() {
            return { conversationId: "c1", text: "ok" };
          },
        },
        sessionStore: new MemorySessionStore(),
        authPolicy: ALLOW_ALL_OWNER,
        defaultExecutionMode: "bypass",
        attachmentsDir,
        attachmentMaxAgeMs: 1_000,
        logFilePath,
        logger: createSilentLogger(),
      });

      await harness.start();
      await new Promise((r) => setTimeout(r, 30));
      await expect(fs.stat(staleFile)).rejects.toThrow();

      await harness.handleMessage(makeMessage("whatsapp", "t1", "u1", "/logs 2"));
      const text = whatsapp.sent[0]?.message.text ?? "";
      expect(text).toContain("entry-1198-");
      expect(text).toContain("entry-1199-");
      expect(text).not.toContain("entry-1197-");
      await harness.stop();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("replies with an error instead of silently dropping when resolveText fails", async () => {
    const telegram = new MemoryChannel("telegram");
    const harness = new HarnessService({
      channels: [telegram],
      agent: {
        name: "mock-agy",
        async run() {
          throw new Error("should not run");
        },
      },
      sessionStore: new MemorySessionStore(),
      authPolicy: ALLOW_ALL_OWNER,
      defaultExecutionMode: "accept-edits",
      logger: createSilentLogger(),
    });

    await harness.handleMessage({
      id: "m-err",
      target: { channel: "telegram", threadId: "c1" },
      senderId: "u1",
      text: "",
      resolveText: async () => {
        throw new Error("Attachment exceeds maximum allowed size");
      },
      receivedAt: new Date(),
    });

    expect(telegram.sent).toHaveLength(1);
    expect(telegram.sent[0]?.message.text).toContain(
      "Failed to process inbound attachment: Attachment exceeds maximum allowed size",
    );
  });
});
