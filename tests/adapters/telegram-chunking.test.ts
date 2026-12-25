import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { chunkTelegramMessage } from "../../src/adapters/inbound/telegram/chunking.js";
import {
  formatTelegramThreadId,
  parseTelegramThreadId,
} from "../../src/adapters/inbound/telegram/telegram-adapter.js";
import {
  pruneOldAttachments,
  sanitizeAttachmentName,
} from "../../src/adapters/inbound/shared/attachments.js";

describe("Telegram helpers", () => {
  it("splits long messages into chunks under max length", () => {
    const paragraph = "Hello world line.\n".repeat(300);
    const chunks = chunkTelegramMessage(paragraph, 4096);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(4096);
      expect(chunk.length).toBeGreaterThan(0);
    }
  });

  it("round-trips chatId and optional topic threadId", () => {
    expect(parseTelegramThreadId(formatTelegramThreadId(12345))).toEqual({ chatId: 12345 });
    expect(parseTelegramThreadId(formatTelegramThreadId(-100999, 77))).toEqual({
      chatId: -100999,
      messageThreadId: 77,
    });
  });

  it("sanitizes attachment filenames against path traversal", () => {
    expect(sanitizeAttachmentName("../../etc/passwd")).toBe("passwd");
    expect(sanitizeAttachmentName("my report (final).pdf")).toBe("my_report__final_.pdf");
  });

  it("prunes expired attachments and removes empty directories", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-harness-prune-"));
    try {
      const threadDir = path.join(dir, "123");
      await fs.mkdir(threadDir, { recursive: true });
      const oldFile = path.join(threadDir, "old.jpg");
      const freshFile = path.join(dir, "fresh.jpg");
      await fs.writeFile(oldFile, "old", "utf8");
      await fs.writeFile(freshFile, "fresh", "utf8");

      const oldTime = new Date(Date.now() - 10_000);
      await fs.utimes(oldFile, oldTime, oldTime);

      const removed = await pruneOldAttachments(dir, 1_000);
      expect(removed).toBe(1);
      await expect(fs.stat(oldFile)).rejects.toThrow();
      await expect(fs.stat(threadDir)).rejects.toThrow();
      await expect(fs.stat(freshFile)).resolves.toBeDefined();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
