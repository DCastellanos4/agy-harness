import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IncomingMessage } from "../../src/core/domain/message.js";
import { createSilentLogger } from "../../src/adapters/outbound/logging/structured-logger.js";

const { mockSendMail, mockVerify, mockEmails, flaggedUids } = vi.hoisted(() => ({
  mockSendMail: vi.fn(async () => ({ messageId: "<sent-1@example.com>" })),
  mockVerify: vi.fn(async () => true),
  mockEmails: [] as Array<{ uid: number; source: Buffer; threadId?: string }>,
  flaggedUids: [] as number[],
}));

vi.mock("nodemailer", () => ({
  default: {
    createTransport: vi.fn(() => ({
      verify: mockVerify,
      sendMail: mockSendMail,
      close: vi.fn(),
    })),
  },
}));

vi.mock("imapflow", () => ({
  ImapFlow: class MockImapFlow {
    usable = true;
    on(): void {}
    async connect(): Promise<void> {}
    async logout(): Promise<void> {}
    close(): void {}
    async getMailboxLock() {
      return { release: vi.fn() };
    }
    async search() {
      return mockEmails.map((e) => e.uid);
    }
    async *fetch() {
      for (const email of mockEmails) {
        yield email;
      }
    }
    async messageFlagsAdd(uids: number[]) {
      flaggedUids.push(...uids);
    }
  },
}));

import { EmailAdapter } from "../../src/adapters/inbound/email/email-adapter.js";

function buildRawEmail(opts: {
  from: string;
  to: string;
  subject: string;
  messageId: string;
  authResult?: string;
  body: string;
  attachment?: { filename: string; content: string };
}): Buffer {
  const headers = [
    `From: ${opts.from}`,
    `To: ${opts.to}`,
    `Subject: ${opts.subject}`,
    `Message-ID: ${opts.messageId}`,
    `Authentication-Results: ${opts.authResult ?? "mx.google.com; spf=pass smtp.mailfrom=user@example.com"}`,
    "MIME-Version: 1.0",
  ];

  if (!opts.attachment) {
    return Buffer.from(
      [...headers, "Content-Type: text/plain; charset=utf-8", "", opts.body].join("\r\n"),
      "utf8",
    );
  }

  const boundary = "----agy-test-boundary";
  return Buffer.from(
    [
      ...headers,
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      "",
      `--${boundary}`,
      "Content-Type: text/plain; charset=utf-8",
      "",
      opts.body,
      `--${boundary}`,
      `Content-Type: text/plain; name="${opts.attachment.filename}"`,
      `Content-Disposition: attachment; filename="${opts.attachment.filename}"`,
      "",
      opts.attachment.content,
      `--${boundary}--`,
      "",
    ].join("\r\n"),
    "utf8",
  );
}

describe("EmailAdapter", () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    mockEmails.length = 0;
    flaggedUids.length = 0;
    mockSendMail.mockClear();
    mockVerify.mockClear();
  });

  afterEach(async () => {
    await Promise.all(tempDirs.map((d) => fs.rm(d, { recursive: true, force: true })));
    tempDirs.length = 0;
  });

  it("polls unread IMAP messages, marks \\Seen, defers attachment writes via resolveText, and sends threaded SMTP replies", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-email-test-"));
    tempDirs.push(dir);
    const attachmentsDir = path.join(dir, "attachments");

    mockEmails.push(
      {
        uid: 101,
        threadId: "gmail-thr-101",
        source: buildRawEmail({
          from: "Alice <alice@example.com>",
          to: "agent@example.com",
          subject: "Weekly review",
          messageId: "<m-101@example.com>",
          body: "Please summarize the attached log.",
          attachment: { filename: "report.txt", content: "hello attachment" },
        }),
      },
      {
        uid: 102,
        threadId: "gmail-thr-102",
        source: buildRawEmail({
          from: "Spoofer <fake@example.com>",
          to: "agent@example.com",
          subject: "Spoofed",
          messageId: "<m-102@example.com>",
          authResult: "mx.google.com; spf=fail",
          body: "Should be dropped",
        }),
      },
    );

    const adapter = new EmailAdapter({
      address: "agent@example.com",
      appPassword: "app-password",
      pollIntervalMs: 60_000,
      attachmentsDir,
      logger: createSilentLogger(),
    });

    const received: IncomingMessage[] = [];
    await adapter.start(async (msg) => {
      received.push(msg);
    });

    await vi.waitFor(() => {
      expect(received).toHaveLength(1);
    });
    expect(mockVerify).toHaveBeenCalledTimes(1);
    expect(flaggedUids).toEqual([101, 102]);
    expect(received[0]?.senderId).toBe("alice@example.com");
    expect(received[0]?.target.threadId).toBe("gm-gmail-thr-101");

    // Attachment must not be written until resolveText() runs (post-auth)
    const beforeFiles = await fs.readdir(attachmentsDir).catch(() => []);
    expect(beforeFiles).toEqual([]);

    const resolvedText = await received[0]?.resolveText?.();
    expect(resolvedText).toContain("Please summarize the attached log.");
    expect(resolvedText).toContain("report.txt");

    const replyFile = path.join(dir, "output.txt");
    await fs.writeFile(replyFile, "done", "utf8");
    await adapter.sendMessage(received[0]!.target, {
      text: "Summary ready",
      attachments: [{ path: replyFile }],
    });

    expect(mockSendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "alice@example.com",
        subject: "Re: Weekly review",
        inReplyTo: "<m-101@example.com>",
        text: "Summary ready",
        attachments: [{ path: replyFile }],
      }),
    );

    await adapter.stop();
  });
});
