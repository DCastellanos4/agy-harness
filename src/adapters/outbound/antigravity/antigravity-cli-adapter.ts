import {
  AgentAuthRequiredError,
  AgentExecutionError,
  AgentRateLimitError,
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
import { createSilentLogger } from "../logging/structured-logger.js";
import { runCliProcess } from "../shared/cli-process.js";
import { resolveAgyBinary } from "./binary-resolver.js";
import { AntigravityStreamParser, classifyAntigravityError } from "./stream-parser.js";

export interface AntigravityCliAdapterOptions {
  readonly agyPath?: string;
  readonly timeoutMs?: number;
  readonly logger?: LoggerPort;
}

/** Builds exact `agy` CLI arguments for a headless turn. */
export function buildAgyArgs(input: AgentRunInput): string[] {
  const args: string[] = ["--print", input.prompt, "--output-format", "stream-json"];

  if (input.executionMode === "bypass") {
    args.push("--dangerously-skip-permissions");
  } else {
    args.push("--mode", input.executionMode);
  }

  if (input.conversationId) {
    args.push("--conversation", input.conversationId);
  }
  if (input.model) {
    args.push("--model", input.model);
  }
  if (input.effort) {
    args.push("--effort", input.effort);
  }

  return args;
}

/**
 * Driven Adapter executing Google Antigravity (`agy`) locally in headless stream-json mode.
 */
export class AntigravityCliAdapter implements AgentPort {
  readonly name = "antigravity-cli";
  private readonly timeoutMs: number;
  private readonly logger: LoggerPort;

  constructor(private readonly options: AntigravityCliAdapterOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 300_000;
    this.logger = (options.logger ?? createSilentLogger()).child("agy");
  }

  async healthCheck(): Promise<AgentHealthStatus> {
    try {
      const bin = resolveAgyBinary(this.options.agyPath);
      return { ok: true, detail: `Found agy binary at ${bin}` };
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
    const binaryPath = resolveAgyBinary(this.options.agyPath);
    const args = buildAgyArgs(input);
    const startedAt = Date.now();

    this.logger.info("Spawning agy turn", {
      mode: input.executionMode,
      conversationId: input.conversationId ?? "(new)",
      workspaceDir: input.workspaceDir,
      promptChars: input.prompt.length,
      ...(input.agyHome ? { agyHome: input.agyHome } : {}),
    });

    const parser = new AntigravityStreamParser();
    const { exitCode, stderr } = await runCliProcess({
      binaryPath,
      args,
      cwd: input.workspaceDir,
      env: {
        ...process.env,
        NO_BROWSER: "1",
        ...(input.agyHome ? { HOME: input.agyHome, USERPROFILE: input.agyHome } : {}),
      },
      timeoutMs: this.timeoutMs,
      signal: input.signal,
      logger: this.logger,
      label: "agy",
      onStdoutChunk: (chunk) => parser.push(chunk, onEvent),
    });

    const durationMs = Date.now() - startedAt;
    const parsed = parser.finish(onEvent);
    const combinedDiagnostic = [parsed.errorMessage, stderr].filter(Boolean).join("\n").trim();

    if (stderr.trim()) {
      this.logger.debug("agy stderr output", { stderr: stderr.trim() });
    }

    if (exitCode !== 0 || parsed.status === "ERROR") {
      this.logger.warn("agy turn failed", {
        code: exitCode,
        durationMs,
        status: parsed.status,
        diagnostic: combinedDiagnostic,
      });
      const classified = classifyAntigravityError(combinedDiagnostic || parsed.text);
      if (classified.kind === "auth") {
        throw new AgentAuthRequiredError(combinedDiagnostic || undefined);
      }
      if (classified.kind === "unrecoverable_session") {
        throw new AgentSessionUnrecoverableError(
          combinedDiagnostic || "Conversation cannot be resumed.",
        );
      }
      if (classified.kind === "rate_limit") {
        throw new AgentRateLimitError(
          combinedDiagnostic || "Antigravity rate limit reached.",
          classified.retryAfter,
        );
      }
      throw new AgentExecutionError(
        combinedDiagnostic || `agy exited with code ${exitCode ?? "unknown"}.`,
        exitCode,
      );
    }

    const conversationId = parsed.conversationId ?? input.conversationId ?? "";
    if (!conversationId) {
      this.logger.error("agy completed without conversation_id", { durationMs });
      throw new AgentExecutionError(
        "agy completed without returning a conversation_id in stream-json output.",
        exitCode,
      );
    }

    this.logger.info("agy turn completed", {
      conversationId,
      durationMs,
      outputChars: parsed.text.length,
      deniedActions: parsed.deniedActions.length,
      usage: parsed.usage,
    });

    return {
      conversationId,
      text: parsed.text,
      ...(parsed.deniedActions.length > 0 ? { deniedActions: parsed.deniedActions } : {}),
      ...(parsed.usage ? { usage: parsed.usage } : {}),
    };
  }
}
