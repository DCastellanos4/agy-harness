import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentBinaryNotFoundError } from "../../../core/domain/errors.js";

/**
 * Resolves the Antigravity CLI (`agy`) executable path cross-platform.
 * Checks explicit override, system PATH, and default ~/.gemini/bin install location.
 */
export function resolveAgyBinary(explicitPath?: string): string {
  const trimmed = explicitPath?.trim();
  if (trimmed) {
    if (fsSync.existsSync(trimmed)) {
      return trimmed;
    }
    throw new AgentBinaryNotFoundError(
      `Configured AGY_PATH "${trimmed}" does not exist.`,
    );
  }

  const isWin = process.platform === "win32";
  const candidates = isWin ? ["agy.exe", "agy.cmd", "agy"] : ["agy"];

  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const name of candidates) {
      const fullPath = path.join(dir, name);
      if (isExecutableFile(fullPath)) {
        return fullPath;
      }
    }
  }

  const defaultUserBin = path.join(
    os.homedir(),
    ".gemini",
    "bin",
    isWin ? "agy.exe" : "agy",
  );
  if (isExecutableFile(defaultUserBin)) {
    return defaultUserBin;
  }

  throw new AgentBinaryNotFoundError(
    "Could not locate `agy` in PATH or ~/.gemini/bin. Install Antigravity CLI or set AGY_PATH in .env.",
  );
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fsSync.statSync(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}
