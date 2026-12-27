import { spawn } from "node:child_process";
import fsSync from "node:fs";
import { AgentExecutionError } from "../../../core/domain/errors.js";
import type { LoggerPort } from "../../../core/ports/logger-port.js";

export interface CliProcessResult {
  readonly exitCode: number | null;
  readonly stderr: string;
}

export interface RunCliProcessOptions {
  readonly binaryPath: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly logger: LoggerPort;
  readonly label: string;
  readonly onStdoutChunk: (chunk: string) => void;
}

/**
 * Shared subprocess runner handling Windows .cmd shims, AbortSignal cancellation,
 * timeouts, and process-tree termination without duplicating boilerplate across CLI adapters.
 */
export function runCliProcess(opts: RunCliProcessOptions): Promise<CliProcessResult> {
  if (!fsSync.existsSync(opts.cwd)) {
    return Promise.reject(
      new AgentExecutionError(`Workspace directory does not exist: ${opts.cwd}`),
    );
  }

  // shortcut: Windows .cmd/.bat shims throw EINVAL with shell:false on Node 22+; native .exe uses shell:false.
  const useShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(opts.binaryPath);

  return new Promise<CliProcessResult>((resolve, reject) => {
    const child = spawn(opts.binaryPath, [...opts.args], {
      cwd: opts.cwd,
      shell: useShell,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: opts.env,
    });

    let stderr = "";
    let settled = false;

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

    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      opts.signal?.removeEventListener("abort", onAbort);
    };

    const finishWithError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      opts.logger.warn(`Aborting ${opts.label} turn`);
      terminateChild();
      finishWithError(new AgentExecutionError("Agent turn was cancelled."));
    };

    const timeoutTimer =
      opts.timeoutMs > 0
        ? setTimeout(() => {
            opts.logger.warn(`${opts.label} turn timed out`, { timeoutMs: opts.timeoutMs });
            terminateChild();
            finishWithError(
              new AgentExecutionError(`${opts.label} CLI timed out after ${opts.timeoutMs}ms.`),
            );
          }, opts.timeoutMs)
        : null;

    if (opts.signal?.aborted) {
      onAbort();
      return;
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      opts.onStdoutChunk(chunk.toString("utf8"));
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      opts.logger.error(`Failed to spawn ${opts.label}`, { error: err.message });
      finishWithError(new AgentExecutionError(`Failed to spawn ${opts.label}: ${err.message}`));
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ exitCode: code, stderr });
    });
  });
}
