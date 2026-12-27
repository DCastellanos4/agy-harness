import fs from "node:fs/promises";
import path from "node:path";
import { sanitizePathSegment } from "../../../core/app/path-sandbox.js";

export const MAX_INBOUND_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export const sanitizeAttachmentName = sanitizePathSegment;

/** Fetches a remote attachment with strict byte-size limits before buffering in memory. */
export async function fetchBoundedBytes(
  url: string,
  maxBytes = MAX_INBOUND_ATTACHMENT_BYTES,
): Promise<Buffer> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Attachment download failed with HTTP ${res.status}`);
  }

  const contentLengthHeader = res.headers?.get?.("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`Attachment exceeds maximum allowed size of ${maxBytes} bytes.`);
    }
  }

  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new Error(`Attachment exceeds maximum allowed size of ${maxBytes} bytes.`);
    }
    return buf;
  }

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of res.body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error(`Attachment exceeds maximum allowed size of ${maxBytes} bytes.`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

/** Saves an inbound attachment under `<attachmentsDir>/<channel>-<threadId>/<ts>-<name>`. */
export async function saveInboundAttachment(opts: {
  readonly attachmentsDir: string;
  readonly channel: string;
  readonly threadId: string;
  readonly filename: string;
  readonly bytes: Buffer;
  readonly maxBytes?: number;
}): Promise<string> {
  const limit = opts.maxBytes ?? MAX_INBOUND_ATTACHMENT_BYTES;
  if (opts.bytes.length > limit) {
    throw new Error(`Attachment exceeds maximum allowed size of ${limit} bytes.`);
  }

  const safeFolder = sanitizeAttachmentName(`${opts.channel}-${opts.threadId}`);
  const safeName = sanitizeAttachmentName(opts.filename);
  const targetDir = path.join(opts.attachmentsDir, safeFolder);
  await fs.mkdir(targetDir, { recursive: true });
  const targetPath = path.join(targetDir, `${Date.now()}-${safeName}`);
  await fs.writeFile(targetPath, opts.bytes);
  return targetPath;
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
