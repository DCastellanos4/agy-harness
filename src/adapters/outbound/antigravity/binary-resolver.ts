import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentBinaryNotFoundError } from "../../../core/domain/errors.js";

export interface ResolveBinaryOptions {
  readonly explicitPath?: string;
  readonly envVarName: string;
  readonly baseName: string;
  readonly extraDirs?: readonly string[];
  readonly installHint: string;
}

/**
 * Cross-platform CLI executable resolver shared by Antigravity and OpenCode adapters.
 */
export function resolveCliBinary(opts: ResolveBinaryOptions): string {
  const trimmed = opts.explicitPath?.trim();
  if (trimmed) {
    if (fsSync.existsSync(trimmed)) {
      return trimmed;
    }
    throw new AgentBinaryNotFoundError(
      `Configured ${opts.envVarName} "${trimmed}" does not exist.`,
    );
  }

  const isWin = process.platform === "win32";
  const names = isWin
    ? [`${opts.baseName}.exe`, `${opts.baseName}.cmd`, opts.baseName]
    : [opts.baseName];

  const searchDirs = [
    ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean),
    ...(opts.extraDirs ?? []),
  ];

  for (const dir of searchDirs) {
    for (const name of names) {
      const fullPath = path.join(dir, name);
      if (isFile(fullPath)) {
        return fullPath;
      }
    }
  }

  throw new AgentBinaryNotFoundError(opts.installHint);
}

/** Resolves the Google Antigravity CLI (`agy`) executable path. */
export function resolveAgyBinary(explicitPath?: string): string {
  return resolveCliBinary({
    explicitPath,
    envVarName: "AGY_PATH",
    baseName: "agy",
    extraDirs: [path.join(os.homedir(), ".gemini", "bin")],
    installHint:
      "Could not locate `agy` in PATH or ~/.gemini/bin. Install Antigravity CLI or set AGY_PATH in .env.",
  });
}

function isFile(filePath: string): boolean {
  try {
    return fsSync.statSync(filePath).isFile();
  } catch {
    return false;
  }
}
