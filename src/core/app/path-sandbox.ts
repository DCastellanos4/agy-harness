import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

/** Sanitizes untrusted path segments (filenames, thread IDs) against traversal. */
export function sanitizePathSegment(raw: string): string {
  const base = path.basename(raw.trim());
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "_");
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "attachment";
}

/** Deletes downloaded attachments older than `maxAgeMs` and prunes empty directories. */
export async function pruneOldAttachments(
  attachmentsDir: string,
  maxAgeMs: number,
  nowMs = Date.now(),
): Promise<number> {
  let removed = 0;
  let entries: string[];
  try {
    entries = await fs.readdir(attachmentsDir);
  } catch {
    return 0;
  }

  const cutoffMs = nowMs - maxAgeMs;
  for (const entry of entries) {
    const fullPath = path.join(attachmentsDir, entry);
    let stat;
    try {
      stat = await fs.stat(fullPath);
    } catch {
      continue;
    }

    if (stat.isDirectory()) {
      removed += await pruneOldAttachments(fullPath, maxAgeMs, nowMs);
      try {
        const remaining = await fs.readdir(fullPath);
        if (remaining.length === 0) {
          await fs.rmdir(fullPath);
        }
      } catch {
        // Ignore concurrent folder changes.
      }
    } else if (stat.isFile() && stat.mtimeMs < cutoffMs) {
      try {
        await fs.unlink(fullPath);
        removed += 1;
      } catch {
        // Ignore locked files.
      }
    }
  }

  return removed;
}

/** Resolves symlinks/junctions safely, falling back to `path.resolve` if target doesn't exist yet. */
export function safeRealpath(p: string): string {
  const resolved = path.resolve(p);
  try {
    return fsSync.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/** Checks whether `targetPath` (after resolving symlinks) stays inside at least one `allowedRoots`. */
export function isWithinAllowedRoots(targetPath: string, allowedRoots: readonly string[]): boolean {
  const realTarget = safeRealpath(targetPath);
  const normalizedTarget = normalizeForCompare(realTarget);
  return allowedRoots.some((root) => {
    const normalizedRoot = normalizeForCompare(safeRealpath(root));
    const rel = path.relative(normalizedRoot, normalizedTarget);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  });
}

function normalizeForCompare(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}
