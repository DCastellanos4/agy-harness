import os from "node:os";
import path from "node:path";
import {
  AgentExecutionError,
  AgentSessionUnrecoverableError,
} from "../../../core/domain/errors.js";
import type {
  AgentEvent,
  AgentHealthStatus,
  AgentPort,
  AgentRunInput,
  AgentRunOutput,
} from "../../../core/ports/agent-port.js";
import type { LoggerPort } from "../../../core/ports/logger-port.js";
import { resolveCliBinary } from "../antigravity/binary-resolver.js";
import { createSilentLogger } from "../logging/structured-logger.js";
import { runCliProcess } from "../shared/cli-process.js";

export interface OpenCodeCliAdapterOptions {
  readonly opencodePath?: string;
  readonly timeoutMs?: number;
  readonly logger?: LoggerPort;
}

/** Resolves the OpenCode CLI (`opencode`) executable path. */
export function resolveOpenCodeBinary(explicitPath?: string): string {
  return resolveCliBinary({
    explicitPath,
    envVarName: "OPENCODE_PATH",
    baseName: "opencode",
    extraDirs: [path.join(os.homedir(), ".opencode", "bin")],
    installHint:
      "Could not locate `opencode` in PATH or ~/.opencode/bin. Install OpenCode CLI or set OPENCODE_PATH in .env.",
  });
}

/** Builds exact `opencode run --format json` arguments for a headless turn. */
export function buildOpenCodeArgs(input: AgentRunInput): string[] {
  const args: string[] = ["run", "--format", "json"];

  if (input.executionMode === "bypass" || input.executionMode === "auto") {
    args.push("--auto");
  }
  if (input.conversationId) {
    args.push("--session", input.conversationId);
  }
  if (input.model) {
    args.push("--model", input.model);
  }

  args.push("--", input.prompt);
  return args;
}

/** Incremental JSONL parser for `opencode run --format json`. */
export class OpenCodeStreamParser {
  private remainder = "";
  private sessionId: string | null = null;
  private readonly textChunks: string[] = [];
  private errorMessage: string | null = null;

  push(chunk: string, onEvent?: (event: AgentEvent) => void): void {
    const combined = this.remainder + chunk;
    const lines = combined.split(/\r?\n/);
    this.remainder = lines.pop() ?? "";
    for (const line of lines) {
      this.processLine(line, onEvent);
    }
  }

  finish(): { sessionId: string | null; text: string; errorMessage: string | null } {
    if (this.remainder.trim()) {
      this.processLine(this.remainder);
      this.remainder = "";
    }
    return {
      sessionId: this.sessionId,
      text: this.textChunks.join("").trim(),
      errorMessage: this.errorMessage,
    };
  }

  private processLine(rawLine: string, onEvent?: (event: AgentEvent) => void): void {
    const line = rawLine.trim();
    if (!line) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
    const ev = parsed as Record<string, unknown>;

    const sid = readStr(ev.sessionID) || readStr(ev.session_id);
    if (sid) {
      if (!this.sessionId) {
        onEvent?.({ type: "init", conversationId: sid });
      }
      this.sessionId = sid;
    }

    const part = isRec(ev.part) ? ev.part : null;
    const partType = part ? readStr(part.type) : readStr(ev.type);

    if (partType === "text") {
      const txt =
        (part && typeof part.text === "string" ? part.text : "") ||
        (typeof ev.text === "string" ? ev.text : "");
      if (txt) {
        this.textChunks.push(txt);
        onEvent?.({ type: "text", delta: txt });
      }
    } else if (partType === "tool" || partType === "tool_use") {
      const toolName = (part && readStr(part.tool)) || readStr(ev.tool) || "tool";
      onEvent?.({ type: "tool_call", name: toolName });
    }

    if (readStr(ev.type) === "error" || ev.error) {
      const errObj = isRec(ev.error) ? ev.error : null;
      const errMsg =
        (errObj && (readStr(errObj.message) || readStr(errObj.name))) || readStr(ev.message);
      if (errMsg) {
        this.errorMessage = errMsg;
      }
    }
  }
}

/**
 * Driven Adapter executing OpenCode CLI (`opencode run --format json`) as an alternative AgentPort.
 */
export class OpenCodeCliAdapter implements AgentPort {
  readonly name = "opencode-cli";
  private readonly timeoutMs: number;
  private readonly logger: LoggerPort;

  constructor(private readonly options: OpenCodeCliAdapterOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 300_000;
    this.logger = (options.logger ?? createSilentLogger()).child("opencode");
  }

  async healthCheck(): Promise<AgentHealthStatus> {
    try {
      const bin = resolveOpenCodeBinary(this.options.opencodePath);
      return { ok: true, detail: `Found opencode binary at ${bin}` };
    } catch (err) {
      return {
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async run(
    input: AgentRunInput,
    onEvent?: (event: AgentEvent) => void,
  ): Promise<AgentRunOutput> {
    const binaryPath = resolveOpenCodeBinary(this.options.opencodePath);
    const args = buildOpenCodeArgs(input);
    const startedAt = Date.now();

    this.logger.info("Spawning opencode turn", {
      mode: input.executionMode,
      sessionId: input.conversationId ?? "(new)",
      workspaceDir: input.workspaceDir,
      promptChars: input.prompt.length,
    });

    const parser = new OpenCodeStreamParser();
    const { exitCode, stderr } = await runCliProcess({
      binaryPath,
      args,
      cwd: input.workspaceDir,
      env: {
        ...process.env,
        ...(input.agyHome ? { HOME: input.agyHome, USERPROFILE: input.agyHome } : {}),
      },
      timeoutMs: this.timeoutMs,
      signal: input.signal,
      logger: this.logger,
      label: "opencode",
      onStdoutChunk: (chunk) => parser.push(chunk, onEvent),
    });

    const durationMs = Date.now() - startedAt;
    const parsed = parser.finish();
    const diagnostic = [parsed.errorMessage, stderr].filter(Boolean).join("\n").trim();

    if (exitCode !== 0 || parsed.errorMessage) {
      this.logger.warn("opencode turn failed", { code: exitCode, durationMs, diagnostic });
      if (/session.*not\s+found|unknown\s+session|invalid\s+session/i.test(diagnostic)) {
        throw new AgentSessionUnrecoverableError(diagnostic || "OpenCode session not found.");
      }
      throw new AgentExecutionError(
        diagnostic || `opencode exited with code ${exitCode ?? "unknown"}.`,
        exitCode,
      );
    }

    const conversationId = parsed.sessionId ?? input.conversationId ?? `opencode-${Date.now()}`;
    this.logger.info("opencode turn completed", {
      sessionId: conversationId,
      durationMs,
      outputChars: parsed.text.length,
    });

    return {
      conversationId,
      text: parsed.text,
    };
  }
}

function isRec(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStr(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
