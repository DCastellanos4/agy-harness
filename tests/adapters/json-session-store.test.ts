import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JsonSessionStore } from "../../src/adapters/outbound/storage/json-session-store.js";

describe("JsonSessionStore", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
    tempDirs.length = 0;
  });

  it("persists and reloads session records atomically", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-harness-store-"));
    tempDirs.push(dir);
    const storePath = path.join(dir, "sessions.json");

    const store1 = new JsonSessionStore(storePath);
    await store1.save({
      threadKey: "owner:telegram:100",
      ownerId: "owner",
      conversationId: "conv-abc",
      executionMode: "bypass",
      workspaceDir: "/projects/app",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    const store2 = new JsonSessionStore(storePath);
    const loaded = await store2.get("owner:telegram:100");
    expect(loaded?.conversationId).toBe("conv-abc");
    expect(loaded?.executionMode).toBe("bypass");
    expect(loaded?.ownerId).toBe("owner");

    await store2.setPreferredMode("david", "bypass");
    const store3 = new JsonSessionStore(storePath);
    expect(await store3.getPreferredMode("david")).toBe("bypass");
    expect(await store3.getPreferredMode("araceli")).toBeNull();

    await store3.delete("owner:telegram:100");
    expect(await store3.list()).toHaveLength(0);
  });

  it("loads legacy array-format sessions.json files without errors", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-harness-legacy-"));
    tempDirs.push(dir);
    const storePath = path.join(dir, "sessions.json");

    await fs.writeFile(
      storePath,
      JSON.stringify([
        {
          threadKey: "owner:telegram:1",
          conversationId: "legacy-1",
          executionMode: "accept-edits",
          workspaceDir: "/repo",
        },
      ]),
      "utf8",
    );

    const store = new JsonSessionStore(storePath);
    const loaded = await store.get("owner:telegram:1");
    expect(loaded?.conversationId).toBe("legacy-1");
    expect(loaded?.ownerId).toBe("owner");
  });
});
