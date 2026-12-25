import { spawn } from "node:child_process";
import fsSync from "node:fs";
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
    if (!fsSync.existsSync(input.workspaceDir)) {
      throw new AgentExecutionError(`Workspace directory does not exist: ${input.workspaceDir}`);
    }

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

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      NO_BROWSER: "1",
      ...(input.agyHome
        ? {
            HOME: input.agyHome,
            USERPROFILE: input.agyHome,
          }
        : {}),
    };

    // shortcut: Windows .cmd/.bat shims throw EINVAL with shell:false on Node 22+; native .exe uses shell:false.
    const useShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(binaryPath);

    return new Promise<AgentRunOutput>((resolve, reject) => {
      const child = spawn(binaryPath, args, {
        cwd: input.workspaceDir,
        shell: useShell,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: childEnv,
      });

      const parser = new AntigravityStreamParser();
      let stderr = "";
      let settled = false;

      const finishWithError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const terminateChild = () => {
        if (child.killed) return;
        if (process.platform === "win32" && child.pid) {
          spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            windowsHide: true,
            stdio: "ignore",
          });
        } else {
          child.kill("SIGTERM");
        }
      };

      const onAbort = () => {
        this.logger.warn("Aborting agy turn");
        terminateChild();
        finishWithError(new AgentExecutionError("Agent turn was cancelled."));
      };

      const timeoutTimer =
        this.timeoutMs > 0
          ? setTimeout(() => {
              this.logger.warn("agy turn timed out", { timeoutMs: this.timeoutMs });
              terminateChild();
              finishWithError(
                new AgentExecutionError(`Antigravity CLI timed out after ${this.timeoutMs}ms.`),
              );
            }, this.timeoutMs)
          : null;

      const cleanup = () => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        input.signal?.removeEventListener("abort", onAbort);
      };

      if (input.signal?.aborted) {
        onAbort();
        return;
      }
      input.signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout.on("data", (chunk: Buffer) => {
        parser.push(chunk.toString("utf8"), onEvent);
      });

      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });

      child.on("error", (err) => {
        this.logger.error("Failed to spawn agy", { error: err.message });
        finishWithError(new AgentExecutionError(`Failed to spawn agy: ${err.message}`));
      });

      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        cleanup();

        const durationMs = Date.now() - startedAt;
        const parsed = parser.finish(onEvent);
        const combinedDiagnostic = [parsed.errorMessage, stderr].filter(Boolean).join("\n").trim();

        if (stderr.trim()) {
          this.logger.debug("agy stderr output", { stderr: stderr.trim() });
        }

        if (code !== 0 || parsed.status === "ERROR") {
          this.logger.warn("agy turn failed", {
            code,
            durationMs,
            status: parsed.status,
            diagnostic: combinedDiagnostic,
          });
          const classified = classifyAntigravityError(combinedDiagnostic || parsed.text);
          if (classified.kind === "auth") {
            reject(new AgentAuthRequiredError(combinedDiagnostic || undefined));
            return;
          }
          if (classified.kind === "unrecoverable_session") {
            reject(
              new AgentSessionUnrecoverableError(
                combinedDiagnostic || "Conversation cannot be resumed.",
              ),
            );
            return;
          }
          if (classified.kind === "rate_limit") {
            reject(
              new AgentRateLimitError(
                combinedDiagnostic || "Antigravity rate limit reached.",
                classified.retryAfter,
              ),
            );
            return;
          }

          reject(
            new AgentExecutionError(
              combinedDiagnostic || `agy exited with code ${code ?? "unknown"}.`,
              code,
            ),
          );
          return;
        }

        const conversationId = parsed.conversationId ?? input.conversationId ?? "";
        if (!conversationId) {
          this.logger.error("agy completed without conversation_id", { durationMs });
          reject(
            new AgentExecutionError(
              "agy completed without returning a conversation_id in stream-json output.",
              code,
            ),
          );
          return;
        }

        this.logger.info("agy turn completed", {
          conversationId,
          durationMs,
          outputChars: parsed.text.length,
          deniedActions: parsed.deniedActions.length,
          usage: parsed.usage,
        });

        resolve({
          conversationId,
          text: parsed.text,
          ...(parsed.deniedActions.length > 0 ? { deniedActions: parsed.deniedActions } : {}),
          ...(parsed.usage ? { usage: parsed.usage } : {}),
        });
      });
    });
  }
}
