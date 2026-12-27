import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { Principal } from "../domain/auth.js";
import type { ReplyTarget } from "../domain/message.js";
import {
  parseExecutionMode,
  type ExecutionMode,
  type SessionRecord,
} from "../domain/session.js";
import type { SessionStorePort } from "../ports/session-store-port.js";
import { isValidCronExpression, type CronScheduler } from "./cron-scheduler.js";
import { isWithinAllowedRoots } from "./path-sandbox.js";

export interface CommandContext {
  readonly threadKey: string;
  readonly principal: Principal;
  readonly target?: ReplyTarget;
  readonly agentName: string;
  readonly defaultExecutionMode: ExecutionMode;
  readonly defaultModel?: string;
  readonly logFilePath?: string;
  readonly sessionStore: SessionStorePort;
  readonly cronScheduler?: CronScheduler;
}

export interface CommandResult {
  readonly handled: true;
  readonly replyText: string;
  readonly continueWithPrompt?: string;
}

/**
 * Handles built-in harness slash commands before invoking the AI agent.
 * Enforces each Principal's allowedModes, allowedWorkspaces, and session ownership isolation.
 * When a setup command succeeds with trailing lines (e.g. `/mode yolo\nScan the repo`),
 * `continueWithPrompt` carries the remaining prompt so the turn executes immediately.
 */
export async function handleHarnessCommand(
  rawText: string,
  ctx: CommandContext,
): Promise<CommandResult | null> {
  const text = rawText.trim();
  if (!text.startsWith("/")) {
    return null;
  }

  const newlineMatch = /\r?\n/.exec(text);
  const firstLine = (newlineMatch ? text.slice(0, newlineMatch.index) : text).trim();
  const trailingPrompt = newlineMatch
    ? text.slice(newlineMatch.index + newlineMatch[0].length).trim()
    : "";

  const [rawCommand = "", ...args] = firstLine.split(/\s+/);
  // Strip optional @botname suffix from Telegram group commands (e.g. /status@my_bot)
  const command = rawCommand.split("@")[0]?.toLowerCase() ?? "";

  if (command === "/help" || command === "/start") {
    return {
      handled: true,
      replyText: [
        "Harness commands:",
        "• /help — Show this command list",
        "• /status — Show user, thread, conversationId, mode, model, and workspace",
        `• /mode [${ctx.principal.allowedModes.join("|")}] — Inspect or switch execution mode`,
        "• /model [name|default] — Inspect or switch model for this thread",
        "• /workspace [path|default] — Inspect or switch workspace (within allowed roots)",
        "• /new (or /reset) — Start a fresh conversation (preserves mode/workspace)",
        "• /session <id> — Attach this thread to an existing Antigravity conversationId",
        "• /cron [list|add <5-fields> <prompt>|pause <id>|resume <id>|rm <id>] — Schedule recurring tasks",
        "• /logs [lines] — Show recent harness log lines (admin only)",
        "• /cancel — Abort the currently running turn for this thread",
      ].join("\n"),
    };
  }

  if (command === "/logs") {
    if (!ctx.principal.allowedModes.includes("bypass")) {
      return {
        handled: true,
        replyText: "Access denied: `/logs` requires admin (`bypass`) permissions.",
      };
    }
    if (!ctx.logFilePath) {
      return { handled: true, replyText: "No log file available yet." };
    }
    const requested = Number(args[0] ?? "15");
    const count = Number.isFinite(requested) ? Math.min(50, Math.max(1, Math.trunc(requested))) : 15;
    const tail = await readLogTail(ctx.logFilePath, count);
    if (tail === null) {
      return { handled: true, replyText: "No log file available yet." };
    }
    return {
      handled: true,
      replyText: tail ? `\`\`\`text\n${tail}\n\`\`\`` : "Log file is empty.",
    };
  }

  if (command === "/status") {
    const existing = await ctx.sessionStore.get(ctx.threadKey);
    const fallbackMode = await resolveDefaultMode(ctx);
    const mode = existing?.executionMode ?? fallbackMode;
    const workspace = existing?.workspaceDir ?? ctx.principal.workspaceDir;
    const model = existing?.model ?? ctx.defaultModel ?? "(agy default)";
    const convId = existing?.conversationId ?? "(none — next message starts a new conversation)";
    return {
      handled: true,
      replyText: [
        `User: ${ctx.principal.id}`,
        `Agent: ${ctx.agentName}`,
        `Thread: ${ctx.threadKey}`,
        `Conversation: ${convId}`,
        `Mode: ${formatModeLabel(mode)}`,
        `Model: ${model}`,
        `Workspace: ${workspace}`,
      ].join("\n"),
    };
  }

  if (command === "/new" || command === "/reset") {
    const existing = await ctx.sessionStore.get(ctx.threadKey);
    const now = new Date().toISOString();
    const fallbackMode = await resolveDefaultMode(ctx);
    const next: SessionRecord = {
      threadKey: ctx.threadKey,
      ownerId: ctx.principal.id,
      executionMode: fallbackMode,
      workspaceDir: existing?.workspaceDir ?? ctx.principal.workspaceDir,
      ...(existing?.model ? { model: existing.model } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    await ctx.sessionStore.save(next);
    return {
      handled: true,
      replyText: `Started a fresh conversation. Mode remains \`${next.executionMode}\`.`,
      ...(trailingPrompt ? { continueWithPrompt: trailingPrompt } : {}),
    };
  }

  if (command === "/session") {
    const targetId = args[0]?.trim();
    if (!targetId) {
      return { handled: true, replyText: "Usage: /session <conversationId>" };
    }

    // Prevent attaching to a conversationId already owned by another principal.
    const allSessions = await ctx.sessionStore.list();
    const foreignSession = allSessions.find(
      (s) => s.conversationId === targetId && s.ownerId !== ctx.principal.id,
    );
    if (foreignSession) {
      return {
        handled: true,
        replyText: "Access denied: that conversation belongs to another user.",
      };
    }

    const existing = await ctx.sessionStore.get(ctx.threadKey);
    const now = new Date().toISOString();
    const fallbackMode = await resolveDefaultMode(ctx);
    const next: SessionRecord = {
      threadKey: ctx.threadKey,
      ownerId: ctx.principal.id,
      conversationId: targetId,
      executionMode: existing?.executionMode ?? fallbackMode,
      workspaceDir: existing?.workspaceDir ?? ctx.principal.workspaceDir,
      ...(existing?.model ? { model: existing.model } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    await ctx.sessionStore.save(next);
    return {
      handled: true,
      replyText: `Attached thread to conversation \`${targetId}\`.`,
      ...(trailingPrompt ? { continueWithPrompt: trailingPrompt } : {}),
    };
  }

  if (command === "/model") {
    const rawArg = args[0]?.trim();
    const existing = await ctx.sessionStore.get(ctx.threadKey);

    if (!rawArg) {
      const current = existing?.model ?? ctx.defaultModel ?? "(agy default)";
      return {
        handled: true,
        replyText: `Current model: \`${current}\`\nUsage: /model <model-id> or /model default`,
      };
    }

    const now = new Date().toISOString();
    const fallbackMode = await resolveDefaultMode(ctx);
    const clearOverride = rawArg.toLowerCase() === "default";
    const next: SessionRecord = {
      threadKey: ctx.threadKey,
      ownerId: ctx.principal.id,
      ...(existing?.conversationId ? { conversationId: existing.conversationId } : {}),
      executionMode: existing?.executionMode ?? fallbackMode,
      workspaceDir: existing?.workspaceDir ?? ctx.principal.workspaceDir,
      ...(!clearOverride ? { model: rawArg } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    await ctx.sessionStore.save(next);
    return {
      handled: true,
      replyText: clearOverride
        ? `Model override cleared (using \`${ctx.defaultModel ?? "agy default"}\`).`
        : `Model updated to \`${rawArg}\` for this thread.`,
      ...(trailingPrompt ? { continueWithPrompt: trailingPrompt } : {}),
    };
  }

  if (command === "/workspace") {
    const rawPath = firstLine.slice(rawCommand.length).trim();
    const existing = await ctx.sessionStore.get(ctx.threadKey);
    const allowedRoots = getAllowedWorkspaces(ctx.principal);

    if (!rawPath) {
      const current = existing?.workspaceDir ?? ctx.principal.workspaceDir;
      return {
        handled: true,
        replyText: [
          `Current workspace: ${current}`,
          `Allowed roots:\n${allowedRoots.map((r) => `• ${r}`).join("\n")}`,
          "Usage: /workspace <path> or /workspace default",
        ].join("\n"),
      };
    }

    const resolvedTarget =
      rawPath.toLowerCase() === "default"
        ? ctx.principal.workspaceDir
        : path.resolve(existing?.workspaceDir ?? ctx.principal.workspaceDir, rawPath);

    if (!isWithinAllowedRoots(resolvedTarget, allowedRoots)) {
      return {
        handled: true,
        replyText: `Access denied: "${resolvedTarget}" is outside your allowed workspace roots.`,
      };
    }

    if (!isExistingDirectory(resolvedTarget)) {
      return {
        handled: true,
        replyText: `Workspace directory does not exist: ${resolvedTarget}`,
      };
    }

    const now = new Date().toISOString();
    const fallbackMode = await resolveDefaultMode(ctx);
    // Reset conversationId because Antigravity conversations are bound to their workspace.
    const next: SessionRecord = {
      threadKey: ctx.threadKey,
      ownerId: ctx.principal.id,
      executionMode: existing?.executionMode ?? fallbackMode,
      workspaceDir: resolvedTarget,
      ...(existing?.model ? { model: existing.model } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    await ctx.sessionStore.save(next);
    return {
      handled: true,
      replyText: `Workspace switched to \`${resolvedTarget}\` (started a fresh conversation for this workspace).`,
      ...(trailingPrompt ? { continueWithPrompt: trailingPrompt } : {}),
    };
  }

  if (command === "/mode") {
    const rawArg = args[0]?.trim();
    const fallbackMode = await resolveDefaultMode(ctx);

    if (!rawArg) {
      const existing = await ctx.sessionStore.get(ctx.threadKey);
      const current = existing?.executionMode ?? fallbackMode;
      const yoloHint = ctx.principal.allowedModes.includes("bypass")
        ? " (alias: yolo -> bypass)"
        : "";
      return {
        handled: true,
        replyText: [
          `Current mode: ${formatModeLabel(current)}`,
          `Allowed for your user: ${ctx.principal.allowedModes.join(", ")}${yoloHint}`,
        ].join("\n"),
      };
    }

    const parsed = parseExecutionMode(rawArg);
    if (!parsed) {
      return {
        handled: true,
        replyText: `Unknown mode "${rawArg}". Allowed options: ${ctx.principal.allowedModes.join(", ")}.`,
      };
    }

    if (!ctx.principal.allowedModes.includes(parsed)) {
      return {
        handled: true,
        replyText: `Mode "${parsed}" is not permitted for user "${ctx.principal.id}". Allowed: ${ctx.principal.allowedModes.join(", ")}.`,
      };
    }

    await ctx.sessionStore.setPreferredMode?.(ctx.principal.id, parsed);

    const existing = await ctx.sessionStore.get(ctx.threadKey);
    const now = new Date().toISOString();
    const next: SessionRecord = {
      threadKey: ctx.threadKey,
      ownerId: ctx.principal.id,
      ...(existing?.conversationId ? { conversationId: existing.conversationId } : {}),
      executionMode: parsed,
      workspaceDir: existing?.workspaceDir ?? ctx.principal.workspaceDir,
      ...(existing?.model ? { model: existing.model } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    await ctx.sessionStore.save(next);

    const warning =
      parsed === "bypass"
        ? "\n⚠️ Warning: `--dangerously-skip-permissions` is active for your user. All tool/shell calls will run without confirmation."
        : "";
    return {
      handled: true,
      replyText: `Execution mode saved for user \`${ctx.principal.id}\`: ${formatModeLabel(parsed)}.${warning}`,
      ...(trailingPrompt ? { continueWithPrompt: trailingPrompt } : {}),
    };
  }

  if (command === "/cron") {
    if (!ctx.cronScheduler) {
      return { handled: true, replyText: "Cron scheduler is not enabled on this harness." };
    }

    const action = (args[0] ?? "list").toLowerCase();
    if (action === "list") {
      const jobs = await ctx.cronScheduler.list(ctx.principal.id);
      if (jobs.length === 0) {
        return {
          handled: true,
          replyText:
            "No scheduled cron jobs.\nUsage: `/cron add <min hour dom mon dow> <prompt>` or `/cron rm <id>`",
        };
      }
      const lines = jobs.map(
        (j) =>
          `• \`${j.id}\`${j.paused ? " [PAUSED]" : ""} | \`${j.cronExpr}\` | ${j.target.channel} | ${j.prompt.slice(0, 60)}${j.prompt.length > 60 ? "..." : ""}`,
      );
      return { handled: true, replyText: `Scheduled cron jobs:\n${lines.join("\n")}` };
    }

    if (action === "add") {
      const cronFields = args.slice(1, 6);
      const cronExpr = cronFields.join(" ");
      const inlinePrompt = args.slice(6).join(" ").trim();
      const prompt = [inlinePrompt, trailingPrompt].filter(Boolean).join("\n").trim();

      if (cronFields.length < 5 || !isValidCronExpression(cronExpr) || !prompt) {
        return {
          handled: true,
          replyText:
            "Usage: `/cron add <min hour dom mon dow> <prompt>` (e.g. `/cron add 0 9 * * * Summarize inbox`)",
        };
      }
      if (!ctx.target) {
        return { handled: true, replyText: "Cannot schedule cron job without channel target." };
      }

      const existing = await ctx.sessionStore.get(ctx.threadKey);
      const executionMode = existing?.executionMode ?? (await resolveDefaultMode(ctx));
      const workspaceDir = existing?.workspaceDir ?? ctx.principal.workspaceDir;
      const model = existing?.model ?? ctx.defaultModel;

      const job = await ctx.cronScheduler.add({
        ownerId: ctx.principal.id,
        threadKey: ctx.threadKey,
        target: ctx.target,
        cronExpr,
        prompt,
        workspaceDir,
        executionMode,
        ...(model ? { model } : {}),
      });

      return {
        handled: true,
        replyText: `Scheduled cron job \`${job.id}\` (\`${job.cronExpr}\`) on \`${job.target.channel}\` (${formatModeLabel(job.executionMode)}).`,
      };
    }

    if (action === "pause" || action === "resume") {
      const id = args[1]?.trim();
      if (!id) {
        return { handled: true, replyText: `Usage: \`/cron ${action} <job-id>\`` };
      }
      const paused = action === "pause";
      const ok = await ctx.cronScheduler.setPaused(ctx.principal.id, id, paused);
      return {
        handled: true,
        replyText: ok
          ? `${paused ? "Paused" : "Resumed"} cron job \`${id}\`.`
          : `Cron job \`${id}\` not found for user \`${ctx.principal.id}\`.`,
      };
    }

    if (action === "rm" || action === "del" || action === "delete") {
      const id = args[1]?.trim();
      if (!id) {
        return { handled: true, replyText: "Usage: `/cron rm <job-id>`" };
      }
      const removed = await ctx.cronScheduler.remove(ctx.principal.id, id);
      return {
        handled: true,
        replyText: removed
          ? `Removed cron job \`${id}\`.`
          : `Cron job \`${id}\` not found for user \`${ctx.principal.id}\`.`,
      };
    }

    return {
      handled: true,
      replyText:
        "Usage: `/cron list`, `/cron add <min hour dom mon dow> <prompt>`, `/cron pause <id>`, `/cron resume <id>`, or `/cron rm <id>`",
    };
  }

  // Pass unrecognized slash commands (e.g. Antigravity skills) straight to the agent.
  return null;
}

async function resolveDefaultMode(ctx: CommandContext): Promise<ExecutionMode> {
  const preferredMode = await ctx.sessionStore.getPreferredMode?.(ctx.principal.id);
  const candidate = preferredMode ?? ctx.principal.defaultMode ?? ctx.defaultExecutionMode;
  return ctx.principal.allowedModes.includes(candidate)
    ? candidate
    : (ctx.principal.allowedModes[0] ?? "accept-edits");
}

function getAllowedWorkspaces(principal: Principal): readonly string[] {
  const roots = principal.allowedWorkspaces?.length
    ? principal.allowedWorkspaces
    : [principal.workspaceDir];
  return roots.map((r) => path.resolve(r));
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return fsSync.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

const LOG_TAIL_MAX_BYTES = 64 * 1024;

async function readLogTail(filePath: string, lineCount: number): Promise<string | null> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(filePath, "r");
  } catch (err) {
    if ((err as { code?: string })?.code === "ENOENT") return null;
    throw err;
  }

  try {
    const stat = await handle.stat();
    if (stat.size === 0) return "";
    const bytesToRead = Math.min(stat.size, LOG_TAIL_MAX_BYTES);
    const offset = stat.size - bytesToRead;
    const buf = Buffer.allocUnsafe(bytesToRead);
    const { bytesRead } = await handle.read(buf, 0, bytesToRead, offset);
    let text = buf.subarray(0, bytesRead).toString("utf8");
    if (offset > 0) {
      const firstNewline = text.indexOf("\n");
      if (firstNewline >= 0) {
        text = text.slice(firstNewline + 1);
      }
    }
    return text.trimEnd().split(/\r?\n/).slice(-lineCount).join("\n");
  } finally {
    await handle.close();
  }
}

function formatModeLabel(mode: ExecutionMode): string {
  return mode === "bypass" ? "bypass (--dangerously-skip-permissions)" : mode;
}
