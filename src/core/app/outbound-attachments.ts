import fsSync from "node:fs";
import path from "node:path";
import type { OutgoingAttachment } from "../domain/message.js";

const SEND_FILE_RE = /\[\[send_file:([^\]]+)\]\]/gi;
const BLOCKED_BASENAMES = new Set([".env", ".env.local", "users.json", "sessions.json"]);

export interface ExtractedAttachmentsResult {
  readonly cleanText: string;
  readonly attachments: readonly OutgoingAttachment[];
  readonly rejectedPaths: readonly string[];
}

/**
 * Extracts `[[send_file:<path>]]` directives from agent output and verifies each target
 * is an existing regular file inside the Principal's allowed directories (symlink-safe).
 */
export function extractOutboundAttachments(
  rawText: string,
  allowedRoots: readonly string[],
): ExtractedAttachmentsResult {
  const attachments: OutgoingAttachment[] = [];
  const rejectedPaths: string[] = [];
  const seen = new Set<string>();
  const baseDir = allowedRoots[0] ?? process.cwd();

  const cleanText = rawText
    .replace(SEND_FILE_RE, (_full, rawTarget: string) => {
      const trimmed = rawTarget.trim().replace(/^["']|["']$/g, "");
      if (!trimmed) return "";

      const resolved = path.resolve(baseDir, trimmed);
      if (seen.has(resolved)) return "";
      seen.add(resolved);

      if (!isAllowedAttachmentPath(resolved, allowedRoots)) {
        rejectedPaths.push(trimmed);
        return "";
      }

      attachments.push({ path: resolved });
      return "";
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { cleanText, attachments, rejectedPaths };
}

function isAllowedAttachmentPath(resolvedPath: string, allowedRoots: readonly string[]): boolean {
  let realTarget: string;
  try {
    if (!fsSync.statSync(resolvedPath).isFile()) {
      return false;
    }
    realTarget = fsSync.realpathSync(resolvedPath);
  } catch {
    return false;
  }

  const baseName = path.basename(realTarget).toLowerCase();
  if (BLOCKED_BASENAMES.has(baseName) || baseName.startsWith(".env.")) {
    return false;
  }

  const normalizedTarget = normalizeForCompare(realTarget);
  return allowedRoots.some((root) => {
    const resolvedRoot = safeRealpath(root);
    const normalizedRoot = normalizeForCompare(resolvedRoot);
    const rel = path.relative(normalizedRoot, normalizedTarget);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  });
}

function safeRealpath(p: string): string {
  const resolved = path.resolve(p);
  try {
    return fsSync.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function normalizeForCompare(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}
