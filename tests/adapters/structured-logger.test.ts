import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StructuredLogger } from "../../src/adapters/outbound/logging/structured-logger.js";

describe("StructuredLogger", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
    tempDirs.length = 0;
  });

  it("writes formatted logs, redacts bot tokens, and rotates oversized log files", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-harness-log-"));
    tempDirs.push(dir);
    const logPath = path.join(dir, "harness.log");

    const logger = new StructuredLogger({
      level: "debug",
      logFilePath: logPath,
      maxFileBytes: 120,
      maxBackups: 2,
      writeToConsole: false,
    }).child("tg");

    logger.info("Using token 1234567890:ABCdefGHIjklMNOpqrsTUVwxyz123456 for bot");
    logger.info("Discord token MTIzNDU2Nzg5MDEyMzQ1Njc4OTAx.AbCdEf.abcdefghijklmnopqrstuvwxyz12345");
    logger.info("Authorization: Bearer super_secret_bearer_token_12345");
    logger.info("Second line pushing file past maxFileBytes rotation threshold");
    logger.info("Third line triggering rotation cleanly");

    const currentContent = await fs.readFile(logPath, "utf8");
    const rotatedContent = await fs.readFile(`${logPath}.1`, "utf8");
    const combined = `${rotatedContent}\n${currentContent}`;

    expect(combined).toContain("[INFO ] [tg]");
    expect(combined).toContain("[REDACTED_TOKEN]");
    expect(combined).not.toContain("ABCdefGHIjklMNOpqrsTUVwxyz123456");
    expect(combined).not.toContain("abcdefghijklmnopqrstuvwxyz12345");
    expect(combined).not.toContain("super_secret_bearer_token_12345");
  });
});
