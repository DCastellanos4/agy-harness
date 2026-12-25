import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { extractOutboundAttachments } from "../../src/core/app/outbound-attachments.js";

describe("extractOutboundAttachments", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
    tempDirs.length = 0;
  });

  it("extracts valid files inside allowedRoots and blocks secrets/traversal", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-harness-attach-"));
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-harness-outside-"));
    tempDirs.push(root, outsideDir);

    const reportPath = path.join(root, "report.txt");
    const envPath = path.join(root, ".env");
    const outsideFile = path.join(outsideDir, "secret.txt");
    await fs.writeFile(reportPath, "ok", "utf8");
    await fs.writeFile(envPath, "TOKEN=123", "utf8");
    await fs.writeFile(outsideFile, "secret", "utf8");

    const raw = [
      "Here is the report:",
      `[[send_file:${reportPath}]]`,
      `[[send_file:${envPath}]]`,
      `[[send_file:${outsideFile}]]`,
    ].join("\n");

    const res = extractOutboundAttachments(raw, [root]);

    expect(res.cleanText).toBe("Here is the report:");
    expect(res.attachments).toEqual([{ path: reportPath }]);
    expect(res.rejectedPaths).toEqual([envPath, outsideFile]);
  });
});
