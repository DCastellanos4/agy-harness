import fsSync from "node:fs";
import path from "node:path";

/**
 * Checks whether a process ID is currently running on the host OS.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as { code?: string }).code;
    return code === "EPERM";
  }
}

export function readPidFile(pidFilePath: string): number | null {
  if (!fsSync.existsSync(pidFilePath)) return null;
  try {
    const raw = fsSync.readFileSync(pidFilePath, "utf8").trim();
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Acquires an exclusive PID lock file to prevent multiple daemon instances from
 * polling the same Telegram/messaging bot token simultaneously.
 */
export function acquirePidLock(pidFilePath: string): () => void {
  const existingPid = readPidFile(pidFilePath);
  if (existingPid && existingPid !== process.pid && isProcessAlive(existingPid)) {
    throw new Error(
      `Another harness instance is already running (PID ${existingPid}). Stop it first or run \`npm run daemon:stop\`.`,
    );
  }

  fsSync.mkdirSync(path.dirname(pidFilePath), { recursive: true });
  fsSync.writeFileSync(pidFilePath, `${process.pid}\n`, "utf8");

  return () => {
    try {
      const current = readPidFile(pidFilePath);
      if (current === process.pid && fsSync.existsSync(pidFilePath)) {
        fsSync.unlinkSync(pidFilePath);
      }
    } catch {
      // Ignore cleanup errors on shutdown.
    }
  };
}
