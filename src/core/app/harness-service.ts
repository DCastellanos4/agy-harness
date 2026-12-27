import path from "node:path";
import type { Principal } from "../domain/auth.js";
import {
  AgentAuthRequiredError,
  AgentBinaryNotFoundError,
  AgentRateLimitError,
  AgentSessionUnrecoverableError,
} from "../domain/errors.js";
import { toThreadKey, type ChannelId, type IncomingMessage } from "../domain/message.js";
import type { ExecutionMode, SessionRecord } from "../domain/session.js";
import type { AgentDeniedAction, AgentPort, ReasoningEffort } from "../ports/agent-port.js";
import type { AuthPolicyPort } from "../ports/auth-port.js";
import type { ChannelPort } from "../ports/channel-port.js";
import type { LoggerPort } from "../ports/logger-port.js";
import type { SessionStorePort } from "../ports/session-store-port.js";
import { handleHarnessCommand } from "./command-router.js";
import { CronScheduler, type CronJobRecord } from "./cron-scheduler.js";
import { extractOutboundAttachments } from "./outbound-attachments.js";
import { isWithinAllowedRoots, pruneOldAttachments, sanitizePathSegment } from "./path-sandbox.js";
import { ThreadQueue } from "./session-queue.js";

const DEFAULT_ATTACHMENT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface HarnessServiceOptions {
  readonly channels: readonly ChannelPort[];
  readonly agent: AgentPort;
  readonly sessionStore: SessionStorePort;
  readonly authPolicy: AuthPolicyPort;
  readonly defaultExecutionMode: ExecutionMode;
  readonly defaultModel?: string;
  readonly defaultEffort?: ReasoningEffort;
  readonly attachmentsDir?: string;
  readonly attachmentMaxAgeMs?: number;
  readonly logFilePath?: string;
  readonly cronStorePath?: string;
  readonly cronTickIntervalMs?: number;
  readonly maxRequestsPerMinute?: number;
  readonly typingIntervalMs?: number;
  readonly startRetries?: number;
  readonly startRetryDelayMs?: number;
  readonly logger: LoggerPort;
}

/**
 * Core hexagonal application service authenticating inbound users to isolated Principals,
 * running agent turns sequentially per user thread, and replying strictly on the same channel.
 */
export class HarnessService {
  private readonly channelMap = new Map<ChannelId, ChannelPort>();
  private readonly queue = new ThreadQueue();
  private readonly activeRuns = new Map<string, AbortController>();
  private readonly rateWindow = new Map<string, number[]>();
  private readonly logger: LoggerPort;
  private readonly typingIntervalMs: number;
  private readonly maxRequestsPerMinute: number;
  private readonly startRetries: number;
  private readonly startRetryDelayMs: number;
  private readonly cronScheduler?: CronScheduler;
  private stopping = false;

  constructor(private readonly options: HarnessServiceOptions) {
    this.logger = options.logger.child("harness");
    this.typingIntervalMs = options.typingIntervalMs ?? 4_000;
    this.maxRequestsPerMinute = options.maxRequestsPerMinute ?? 30;
    this.startRetries = options.startRetries ?? 5;
    this.startRetryDelayMs = options.startRetryDelayMs ?? 5_000;
    for (const channel of options.channels) {
      this.channelMap.set(channel.id, channel);
    }
    if (options.cronStorePath) {
      this.cronScheduler = new CronScheduler(
        options.cronStorePath,
        (job) => this.runScheduledJob(job),
        this.logger,
        options.cronTickIntervalMs,
      );
    }
  }

  async start(): Promise<void> {
    this.stopping = false;
    if (this.options.attachmentsDir) {
      const maxAgeMs = this.options.attachmentMaxAgeMs ?? DEFAULT_ATTACHMENT_MAX_AGE_MS;
      void pruneOldAttachments(this.options.attachmentsDir, maxAgeMs).then((removed) => {
        if (removed > 0) {
          this.logger.info("Pruned expired inbound attachments", { removed });
        }
      });
    }
    for (const channel of this.channelMap.values()) {
      await this.startChannelWithRetry(channel);
      this.logger.info(`Channel "${channel.id}" started.`);
    }
    this.cronScheduler?.start();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.cronScheduler?.stop();
    for (const controller of this.activeRuns.values()) {
      controller.abort();
    }
    this.activeRuns.clear();

    for (const channel of this.channelMap.values()) {
      await channel.stop();
      this.logger.info(`Channel "${channel.id}" stopped.`);
    }
  }

  /** Processes a single normalized inbound message (exposed publicly for unit testing). */
  async handleMessage(message: IncomingMessage): Promise<void> {
    const channel = this.channelMap.get(message.target.channel);
    if (!channel) {
      this.logger.warn("Inbound message for unregistered channel", {
        channel: message.target.channel,
      });
      return;
    }

    const principal = this.options.authPolicy.authorize(message);
    if (!principal) {
      this.logger.warn("Rejected unauthorized sender", {
        channel: message.target.channel,
        senderId: message.senderId,
        threadId: message.target.threadId,
      });
      return;
    }

    if (!this.consumeRateLimit(principal.id)) {
      this.logger.warn("Principal rate limit exceeded", {
        principalId: principal.id,
        channel: message.target.channel,
      });
      await channel.sendMessage(message.target, {
        text: "Rate limit exceeded for your user. Please wait a minute before sending more requests.",
        parseMode: "plain",
      });
      return;
    }

    // Download/resolve inbound attachments only after sender authorization & rate limits pass.
    let rawText: string | null;
    try {
      rawText = message.resolveText ? await message.resolveText() : message.text;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.logger.warn("Failed resolving inbound message", {
        principalId: principal.id,
        channel: message.target.channel,
        error: detail,
      });
      await channel.sendMessage(message.target, {
        text: `Failed to process inbound attachment: ${detail}`,
        parseMode: "plain",
      });
      return;
    }
    const text = (rawText ?? "").trim();
    if (!text) {
      return;
    }

    // Isolate sessions by principal + channel + thread so different people never share contexts.
    const threadKey = `${principal.id}:${toThreadKey(message.target)}`;
    this.logger.debug("Inbound message accepted", {
      principalId: principal.id,
      threadKey,
      chars: text.length,
    });

    if (isCancelCommand(text)) {
      const active = this.activeRuns.get(threadKey);
      if (active) {
        active.abort();
        await channel.sendMessage(message.target, {
          text: "Cancelling the active agent turn for this thread...",
          parseMode: "plain",
        });
      } else {
        await channel.sendMessage(message.target, {
          text: "No active agent turn is currently running in this thread.",
          parseMode: "plain",
        });
      }
      return;
    }

    await this.queue.enqueue(threadKey, async () => {
      const commandResult = await handleHarnessCommand(text, {
        threadKey,
        principal,
        target: message.target,
        agentName: this.options.agent.name,
        defaultExecutionMode: this.options.defaultExecutionMode,
        defaultModel: this.options.defaultModel,
        logFilePath: this.options.logFilePath,
        sessionStore: this.options.sessionStore,
        cronScheduler: this.cronScheduler,
      });

      if (commandResult) {
        this.logger.info("Handled harness command", {
          principalId: principal.id,
          threadKey,
          command: text.split(/\s+/)[0],
          hasTrailingPrompt: Boolean(commandResult.continueWithPrompt),
        });
        if (!commandResult.continueWithPrompt) {
          await channel.sendMessage(message.target, {
            text: commandResult.replyText,
            parseMode: "markdown",
          });
          return;
        }
      }

      const effectiveText = commandResult?.continueWithPrompt ?? text;
      const commandPrefix = commandResult ? `${commandResult.replyText}\n\n` : "";

      const existing = await this.options.sessionStore.get(threadKey);
      const preferredMode = await this.options.sessionStore.getPreferredMode?.(principal.id);
      const executionMode = resolveEffectiveMode(
        existing?.executionMode ?? preferredMode ?? undefined,
        principal,
        this.options.defaultExecutionMode,
      );
      const workspaceDir = resolveAllowedWorkspace(existing?.workspaceDir, principal);
      const workspaceClamped =
        Boolean(existing?.workspaceDir) && workspaceDir !== existing!.workspaceDir;
      const model = existing?.model ?? this.options.defaultModel;

      await this.executeAgentTurn({
        channel,
        target: message.target,
        threadKey,
        principal,
        promptText: effectiveText,
        conversationId: workspaceClamped ? undefined : existing?.conversationId,
        createdAt: existing?.createdAt,
        executionMode,
        workspaceDir,
        model,
        commandPrefix,
        sendTyping: Boolean(channel.sendTyping),
      });
    });
  }

  private async runScheduledJob(job: CronJobRecord): Promise<void> {
    const channel = this.channelMap.get(job.target.channel);
    if (!channel) return;

    const livePrincipal = this.options.authPolicy.getPrincipalById?.(job.ownerId);
    if (this.options.authPolicy.getPrincipalById && !livePrincipal) {
      this.logger.warn("Skipped cron job for revoked or missing principal", {
        jobId: job.id,
        ownerId: job.ownerId,
      });
      return;
    }

    const effectivePrincipal: Principal = livePrincipal ?? {
      id: job.ownerId,
      workspaceDir: job.workspaceDir,
      allowedWorkspaces: [job.workspaceDir],
      allowedModes: [job.executionMode],
      defaultMode: job.executionMode,
    };

    const workspaceDir = resolveAllowedWorkspace(job.workspaceDir, effectivePrincipal);
    const executionMode = resolveEffectiveMode(
      job.executionMode,
      effectivePrincipal,
      this.options.defaultExecutionMode,
    );

    await this.queue.enqueue(job.threadKey, async () => {
      const existing = await this.options.sessionStore.get(job.threadKey);
      await this.executeAgentTurn({
        channel,
        target: job.target,
        threadKey: job.threadKey,
        principal: effectivePrincipal,
        promptText: job.prompt,
        conversationId: existing?.conversationId,
        createdAt: existing?.createdAt,
        executionMode,
        workspaceDir,
        model: job.model,
        commandPrefix: `⏰ [cron \`${job.id}\`]\n\n`,
        sendTyping: false,
      });
    });
  }

  private async executeAgentTurn(input: {
    readonly channel: ChannelPort;
    readonly target: IncomingMessage["target"];
    readonly threadKey: string;
    readonly principal: Principal;
    readonly promptText: string;
    readonly conversationId?: string;
    readonly createdAt?: string;
    readonly executionMode: ExecutionMode;
    readonly workspaceDir: string;
    readonly model?: string;
    readonly commandPrefix: string;
    readonly sendTyping: boolean;
  }): Promise<void> {
    const promptForAgent = input.conversationId
      ? input.promptText
      : `${input.promptText}\n\n[Harness: if asked to send a local file/image back in chat, include [[send_file:<path>]] on its own line.]`;

    const controller = new AbortController();
    this.activeRuns.set(input.threadKey, controller);
    const stopTyping = input.sendTyping
      ? this.startTypingHeartbeat(input.channel, input.target)
      : () => undefined;

    try {
      const { output, recoveredFromStaleSession } = await this.runWithRecovery({
        prompt: promptForAgent,
        conversationId: input.conversationId,
        workspaceDir: input.workspaceDir,
        executionMode: input.executionMode,
        model: input.model,
        effort: this.options.defaultEffort,
        agyHome: input.principal.agyHome,
        signal: controller.signal,
      });

      const now = new Date().toISOString();
      const updatedRecord: SessionRecord = {
        threadKey: input.threadKey,
        ownerId: input.principal.id,
        conversationId: output.conversationId,
        executionMode: input.executionMode,
        workspaceDir: input.workspaceDir,
        ...(input.model ? { model: input.model } : {}),
        createdAt: input.createdAt ?? now,
        updatedAt: now,
      };
      await this.options.sessionStore.save(updatedRecord);

      const threadAttachmentsDir = this.options.attachmentsDir
        ? path.join(
            this.options.attachmentsDir,
            sanitizePathSegment(`${input.target.channel}-${input.target.threadId}`),
          )
        : undefined;
      const allowedRoots = [
        input.workspaceDir,
        ...(input.principal.allowedWorkspaces ?? [input.principal.workspaceDir]),
        ...(threadAttachmentsDir ? [threadAttachmentsDir] : []),
      ];
      const extracted = extractOutboundAttachments(output.text, allowedRoots);

      if (extracted.rejectedPaths.length > 0) {
        this.logger.warn("Blocked unsafe or missing outbound attachment(s)", {
          principalId: input.principal.id,
          rejectedPaths: extracted.rejectedPaths,
        });
      }

      const prefix = recoveredFromStaleSession
        ? "_(Previous conversation could not be resumed; started a fresh session.)_\n\n"
        : "";
      const replyText = formatAgentReply(
        extracted.cleanText,
        output.deniedActions,
        extracted.attachments.length > 0,
        input.executionMode,
        input.principal.allowedModes,
      );

      const attachmentWarning =
        extracted.rejectedPaths.length > 0
          ? `\n\n_(Skipped unavailable or restricted attachment(s): ${extracted.rejectedPaths.join(", ")})_`
          : "";

      await input.channel.sendMessage(input.target, {
        text: `${input.commandPrefix}${prefix}${replyText}${attachmentWarning}`,
        parseMode: "markdown",
        ...(extracted.attachments.length > 0 ? { attachments: extracted.attachments } : {}),
      });
    } catch (err) {
      this.logger.error("Agent turn errored", {
        principalId: input.principal.id,
        threadKey: input.threadKey,
        error: err instanceof Error ? err.message : String(err),
      });
      const replyText = formatErrorForUser(err, controller.signal.aborted);
      await input.channel.sendMessage(input.target, {
        text: `${input.commandPrefix}${replyText}`,
        parseMode: input.commandPrefix ? "markdown" : "plain",
      });
    } finally {
      stopTyping();
      if (this.activeRuns.get(input.threadKey) === controller) {
        this.activeRuns.delete(input.threadKey);
      }
    }
  }

  private async startChannelWithRetry(channel: ChannelPort): Promise<void> {
    const maxAttempts = Math.max(1, 1 + this.startRetries);
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (this.stopping) return;
      try {
        await channel.start((msg) => this.handleMessage(msg));
        return;
      } catch (err) {
        lastError = err;
        if (attempt >= maxAttempts || this.stopping) {
          break;
        }
        const delayMs = Math.min(30_000, this.startRetryDelayMs * attempt);
        this.logger.warn("Channel start failed; retrying", {
          channel: channel.id,
          attempt,
          maxAttempts,
          delayMs,
          error: err instanceof Error ? err.message : String(err),
        });
        await sleep(delayMs);
      }
    }

    throw lastError;
  }

  private consumeRateLimit(principalId: string): boolean {
    if (this.maxRequestsPerMinute <= 0) return true;
    const now = Date.now();
    const cutoff = now - 60_000;
    const recent = (this.rateWindow.get(principalId) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= this.maxRequestsPerMinute) {
      this.rateWindow.set(principalId, recent);
      return false;
    }
    recent.push(now);
    this.rateWindow.set(principalId, recent);
    return true;
  }

  private async runWithRecovery(input: {
    prompt: string;
    conversationId?: string;
    workspaceDir: string;
    executionMode: ExecutionMode;
    model?: string;
    effort?: ReasoningEffort;
    agyHome?: string;
    signal: AbortSignal;
  }) {
    try {
      const output = await this.options.agent.run(input, (event) => {
        if (event.type === "tool_call") {
          this.logger.info("Agent tool call", { tool: event.name });
        }
      });
      return { output, recoveredFromStaleSession: false };
    } catch (err) {
      if (err instanceof AgentSessionUnrecoverableError && input.conversationId) {
        this.logger.warn("Unrecoverable session; retrying fresh", {
          staleConversationId: input.conversationId,
        });
        const output = await this.options.agent.run(
          {
            ...input,
            conversationId: undefined,
          },
          (event) => {
            if (event.type === "tool_call") {
              this.logger.info("Agent tool call", { tool: event.name });
            }
          },
        );
        return { output, recoveredFromStaleSession: true };
      }
      throw err;
    }
  }

  private startTypingHeartbeat(
    channel: ChannelPort,
    target: IncomingMessage["target"],
  ): () => void {
    if (!channel.sendTyping) {
      return () => undefined;
    }
    const trigger = () => {
      void channel.sendTyping?.(target).catch(() => undefined);
    };
    trigger();
    const timer = setInterval(trigger, this.typingIntervalMs);
    return () => clearInterval(timer);
  }
}

function resolveAllowedWorkspace(requested: string | undefined, principal: Principal): string {
  if (!requested) {
    return principal.workspaceDir;
  }
  const allowedRoots = principal.allowedWorkspaces?.length
    ? principal.allowedWorkspaces
    : [principal.workspaceDir];
  return isWithinAllowedRoots(requested, allowedRoots) ? requested : principal.workspaceDir;
}

function resolveEffectiveMode(
  stored: ExecutionMode | undefined,
  principal: Principal,
  globalDefault: ExecutionMode,
): ExecutionMode {
  if (stored && principal.allowedModes.includes(stored)) {
    return stored;
  }
  if (principal.defaultMode && principal.allowedModes.includes(principal.defaultMode)) {
    return principal.defaultMode;
  }
  if (principal.allowedModes.includes(globalDefault)) {
    return globalDefault;
  }
  return principal.allowedModes[0] ?? "accept-edits";
}

function formatAgentReply(
  rawText: string,
  deniedActions: readonly AgentDeniedAction[] | undefined,
  hasAttachments: boolean,
  mode: ExecutionMode,
  allowedModes: readonly ExecutionMode[],
): string {
  const text = rawText.trim();
  const deniedList = deniedActions ?? [];

  if (text && deniedList.length === 0) {
    return text;
  }

  if (deniedList.length > 0) {
    const names = deniedList.map((d) => `${d.displayName} (${d.action})`).join(", ");
    const canBypass = allowedModes.includes("bypass");
    const tip = canBypass
      ? "• Run `/mode yolo` in this thread to allow headless tool/command execution, or\n• Allow the command under `permissions.allow` in `~/.gemini/antigravity-cli/settings.json`."
      : "• Your user profile does not permit `bypass` mode. Ask the host admin to allow the tool in `permissions.allow` (`~/.gemini/antigravity-cli/settings.json`).";

    const notice = [
      `⚠️ Antigravity blocked tool permission(s) in \`${mode}\` mode: ${names}.`,
      "Headless execution cannot show interactive permission prompts.",
      tip,
    ].join("\n");

    return text ? `${text}\n\n${notice}` : notice;
  }

  if (hasAttachments) {
    return "";
  }

  return "(Agent completed with no text output.)";
}

function isCancelCommand(text: string): boolean {
  const token = text.split(/\s+/)[0]?.split("@")[0]?.toLowerCase() ?? "";
  return token === "/cancel";
}

function formatErrorForUser(err: unknown, wasCancelled: boolean): string {
  if (wasCancelled) {
    return "Turn cancelled.";
  }
  if (err instanceof AgentAuthRequiredError) {
    return `Authentication required: ${err.message}`;
  }
  if (err instanceof AgentRateLimitError) {
    const suffix = err.retryAfter ? ` (retry ${err.retryAfter})` : "";
    return `Rate limit reached${suffix}: ${err.message}`;
  }
  if (err instanceof AgentBinaryNotFoundError) {
    return `Antigravity CLI not found: ${err.message}`;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return `Agent execution failed: ${msg}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
