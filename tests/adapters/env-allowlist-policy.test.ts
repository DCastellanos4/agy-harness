import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EnvAllowlistPolicy } from "../../src/adapters/outbound/auth/env-allowlist-policy.js";
import type { IncomingMessage } from "../../src/core/domain/message.js";

function msg(channel: string, senderId: string): IncomingMessage {
  return {
    id: "1",
    target: { channel, threadId: "t1" },
    senderId,
    text: "hello",
    receivedAt: new Date(),
  };
}

describe("EnvAllowlistPolicy", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
    tempDirs.length = 0;
  });

  it("denies remote channels when allowlist is empty (fail-closed) and allows local cli", () => {
    const policy = new EnvAllowlistPolicy({
      fallbackOwnerWorkspaceDir: "/repo",
      fallbackOwnerDefaultMode: "accept-edits",
    });
    expect(policy.authorize(msg("cli", "local-owner"))?.id).toBe("owner");
    expect(policy.authorize(msg("telegram", "123456"))).toBeNull();
    expect(policy.authorize(msg("gmail", "user@example.com"))).toBeNull();
  });

  it("allows configured Telegram IDs and case-insensitive Gmail addresses in single-owner mode", () => {
    const policy = new EnvAllowlistPolicy({
      fallbackOwnerWorkspaceDir: "/repo",
      fallbackOwnerDefaultMode: "accept-edits",
      telegramAllowedIds: ["111222333"],
      gmailAllowedAddresses: ["Owner@Example.com"],
    });

    expect(policy.authorize(msg("telegram", "111222333"))?.id).toBe("owner");
    expect(policy.authorize(msg("telegram", "999999"))).toBeNull();
    expect(policy.authorize(msg("gmail", "owner@example.com"))?.id).toBe("owner");
  });

  it("normalizes WhatsApp numbers across E.164, dashes, and JIDs", () => {
    const policy = new EnvAllowlistPolicy({
      fallbackOwnerWorkspaceDir: "/repo",
      fallbackOwnerDefaultMode: "accept-edits",
      whatsappAllowedIds: ["+34 612-345-678"],
    });
    expect(policy.authorize(msg("whatsapp", "34612345678"))?.id).toBe("owner");
    expect(policy.authorize(msg("whatsapp", "+34 612-345-678"))?.id).toBe("owner");
    expect(policy.authorize(msg("whatsapp", "34612345678:12@s.whatsapp.net"))?.id).toBe("owner");
    expect(policy.authorize(msg("whatsapp", "34699999999"))).toBeNull();
  });

  it("resolves isolated per-user Principals from users.json", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-harness-users-"));
    tempDirs.push(dir);
    const usersPath = path.join(dir, "users.json");

    await fs.writeFile(
      usersPath,
      JSON.stringify([
        {
          id: "david",
          workspaceDir: path.join(dir, "david-ws"),
          allowedModes: ["accept-edits", "bypass"],
          channels: { telegram: ["101"] },
        },
        {
          id: "guest",
          workspaceDir: path.join(dir, "guest-ws"),
          allowedModes: ["plan"],
          agyHome: path.join(dir, "guest-home"),
          channels: { telegram: ["202"] },
        },
      ]),
      "utf8",
    );

    const policy = new EnvAllowlistPolicy({
      usersFilePath: usersPath,
      fallbackOwnerWorkspaceDir: "/unused",
      fallbackOwnerDefaultMode: "accept-edits",
    });

    const david = policy.authorize(msg("telegram", "101"));
    const guest = policy.authorize(msg("telegram", "202"));
    expect(david?.id).toBe("david");
    expect(david?.allowedModes).toEqual(["accept-edits", "bypass"]);
    expect(guest?.id).toBe("guest");
    expect(guest?.allowedModes).toEqual(["plan"]);
    expect(guest?.agyHome).toBe(path.join(dir, "guest-home"));
    expect(policy.authorize(msg("telegram", "303"))).toBeNull();
  });

  it("throws explicitly on invalid users.json entries instead of falling back to .env", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-harness-bad-users-"));
    tempDirs.push(dir);
    const usersPath = path.join(dir, "users.json");

    await fs.writeFile(
      usersPath,
      JSON.stringify([{ id: "david", channels: { telegram: ["101"] } }]),
      "utf8",
    );

    expect(
      () =>
        new EnvAllowlistPolicy({
          usersFilePath: usersPath,
          fallbackOwnerWorkspaceDir: "/fallback",
          fallbackOwnerDefaultMode: "accept-edits",
          telegramAllowedIds: ["101"],
        }),
    ).toThrow(/Invalid user entry at index 0/);
  });

  it("hot-reloads users.json when file mtime/contents change on disk", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-harness-hotreload-"));
    tempDirs.push(dir);
    const usersPath = path.join(dir, "users.json");

    await fs.writeFile(
      usersPath,
      JSON.stringify([
        {
          id: "david",
          workspaceDir: path.join(dir, "david-ws"),
          allowedModes: ["accept-edits", "bypass"],
          channels: { telegram: ["101"] },
        },
      ]),
      "utf8",
    );

    const policy = new EnvAllowlistPolicy({
      usersFilePath: usersPath,
      fallbackOwnerWorkspaceDir: "/unused",
      fallbackOwnerDefaultMode: "accept-edits",
    });

    expect(policy.authorize(msg("telegram", "101"))?.id).toBe("david");
    expect(policy.authorize(msg("telegram", "202"))).toBeNull();

    // Update users.json with a newer mtime (explicit bump avoids coarse filesystem timestamp ties)
    await new Promise((r) => setTimeout(r, 25));
    await fs.writeFile(
      usersPath,
      JSON.stringify([
        {
          id: "david",
          workspaceDir: path.join(dir, "david-ws"),
          allowedModes: ["accept-edits"],
          channels: { telegram: ["101"] },
        },
        {
          id: "friend",
          workspaceDir: path.join(dir, "friend-ws"),
          allowedModes: ["plan"],
          channels: { telegram: ["202"] },
        },
      ]),
      "utf8",
    );
    const future = new Date(Date.now() + 2000);
    await fs.utimes(usersPath, future, future);

    expect(policy.authorize(msg("telegram", "202"))?.id).toBe("friend");
    expect(policy.getPrincipalById("david")?.allowedModes).toEqual(["accept-edits"]);
  });
});
