import fsSync from "node:fs";
import path from "node:path";

/** Sanitizes untrusted path segments (filenames, thread IDs) against traversal. */
export function sanitizePathSegment(raw: string): string {
  const base = path.basename(raw.trim());
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "_");
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "attachment";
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
