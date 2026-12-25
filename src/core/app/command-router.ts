import fsSync from "node:fs";
import path from "node:path";
import type { Principal } from "../domain/auth.js";
import {
  parseExecutionMode,
  type ExecutionMode,
  type SessionRecord,
} from "../domain/session.js";
import type { SessionStorePort } from "../ports/session-store-port.js";

export interface CommandContext {
  readonly threadKey: string;
  readonly principal: Principal;
  readonly agentName: string;
  readonly defaultExecutionMode: ExecutionMode;
  readonly defaultModel?: string;
  readonly sessionStore: SessionStorePort;
}

export interface CommandResult {
  readonly handled: true;
  readonly replyText: string;
}

/**
 * Handles built-in harness slash commands before invoking the AI agent.
 * Enforces each Principal's allowedModes, allowedWorkspaces, and session ownership isolation.
 */
export async function handleHarnessCommand(
  rawText: string,
  ctx: CommandContext,
): Promise<CommandResult | null> {
  const text = rawText.trim();
  if (!text.startsWith("/")) {
    return null;
  }

  const [rawCommand = "", ...args] = text.split(/\s+/);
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
        "• /cancel — Abort the currently running turn for this thread",
      ].join("\n"),
    };
  }

  if (command === "/status") {
    const existing = await ctx.sessionStore.get(ctx.threadKey);
    const preferredMode = await ctx.sessionStore.getPreferredMode?.(ctx.principal.id);
    const fallbackMode = preferredMode ?? ctx.principal.defaultMode ?? ctx.defaultExecutionMode;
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
    const preferredMode = await ctx.sessionStore.getPreferredMode?.(ctx.principal.id);
    const now = new Date().toISOString();
    const fallbackMode = preferredMode ?? ctx.principal.defaultMode ?? ctx.defaultExecutionMode;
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
    const fallbackMode = ctx.principal.defaultMode ?? ctx.defaultExecutionMode;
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
    const fallbackMode = ctx.principal.defaultMode ?? ctx.defaultExecutionMode;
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
    };
  }

  if (command === "/workspace") {
    const rawPath = text.slice(rawCommand.length).trim();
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
    const fallbackMode = ctx.principal.defaultMode ?? ctx.defaultExecutionMode;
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
    };
  }

  if (command === "/mode") {
    const rawArg = args[0]?.trim();
    const preferredMode = await ctx.sessionStore.getPreferredMode?.(ctx.principal.id);
    const fallbackMode = preferredMode ?? ctx.principal.defaultMode ?? ctx.defaultExecutionMode;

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
    };
  }

  // Pass unrecognized slash commands (e.g. Antigravity skills) straight to the agent.
  return null;
}

function getAllowedWorkspaces(principal: Principal): readonly string[] {
  const roots = principal.allowedWorkspaces?.length
    ? principal.allowedWorkspaces
    : [principal.workspaceDir];
  return roots.map((r) => path.resolve(r));
}

function isWithinAllowedRoots(target: string, roots: readonly string[]): boolean {
  const normalizedTarget = normalizeForCompare(path.resolve(target));
  return roots.some((root) => {
    const normalizedRoot = normalizeForCompare(path.resolve(root));
    const rel = path.relative(normalizedRoot, normalizedTarget);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  });
}

function normalizeForCompare(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return fsSync.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function formatModeLabel(mode: ExecutionMode): string {
  return mode === "bypass" ? "bypass (--dangerously-skip-permissions)" : mode;
}
