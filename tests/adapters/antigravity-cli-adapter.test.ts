import { EventEmitter } from "node:events";
import os from "node:os";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AgentAuthRequiredError,
  AgentExecutionError,
  AgentRateLimitError,
} from "../../src/core/domain/errors.js";

const spawnMock = vi.fn();

vi.mock("node:child_process", () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
}));

import {
  AntigravityCliAdapter,
  buildAgyArgs,
} from "../../src/adapters/outbound/antigravity/antigravity-cli-adapter.js";

function createFakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    pid: number;
    killed: boolean;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = 4321;
  child.killed = false;
  child.kill = vi.fn(() => {
    child.killed = true;
    return true;
  });
  return child;
}

describe("AntigravityCliAdapter", () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  it("builds args for accept-edits and bypass modes", () => {
    expect(
      buildAgyArgs({
        prompt: "Explain main.ts",
        workspaceDir: "/repo",
        executionMode: "accept-edits",
      }),
    ).toEqual([
      "--print",
      "Explain main.ts",
      "--output-format",
      "stream-json",
      "--mode",
      "accept-edits",
    ]);

    expect(
      buildAgyArgs({
        prompt: "Fix tests",
        conversationId: "conv-42",
        workspaceDir: "/repo",
        executionMode: "bypass",
        model: "gemini-3.8-flash-high",
        effort: "high",
      }),
    ).toEqual([
      "--print",
      "Fix tests",
      "--output-format",
      "stream-json",
      "--dangerously-skip-permissions",
      "--conversation",
      "conv-42",
      "--model",
      "gemini-3.8-flash-high",
      "--effort",
      "high",
    ]);
  });

  it("streams NDJSON stdout and returns parsed conversationId and text", async () => {
    const fakeChild = createFakeChild();
    spawnMock.mockReturnValue(fakeChild);

    const adapter = new AntigravityCliAdapter({ agyPath: process.execPath });
    const runPromise = adapter.run({
      prompt: "hello",
      workspaceDir: os.tmpdir(),
      executionMode: "bypass",
    });

    fakeChild.stdout.write('{"event":"init","conversation_id":"conv-live-1"}\n');
    fakeChild.stdout.write(
      '{"event":"result","result":{"status":"SUCCESS","response":"CPU OK"}}\n',
    );
    fakeChild.stdout.end();
    fakeChild.emit("close", 0);

    const output = await runPromise;
    expect(output).toEqual({ conversationId: "conv-live-1", text: "CPU OK" });
  });

  it("maps 429 and auth failures to typed domain errors and supports abort", async () => {
    const rateChild = createFakeChild();
    spawnMock.mockReturnValueOnce(rateChild);
    const adapter = new AntigravityCliAdapter({ agyPath: process.execPath });

    const ratePromise = adapter.run({
      prompt: "hi",
      workspaceDir: os.tmpdir(),
      executionMode: "accept-edits",
    });
    rateChild.stderr.write("HTTP 429 quota exceeded. Resets in 10 minutes.\n");
    rateChild.emit("close", 1);
    await expect(ratePromise).rejects.toBeInstanceOf(AgentRateLimitError);

    const authChild = createFakeChild();
    spawnMock.mockReturnValueOnce(authChild);
    const authPromise = adapter.run({
      prompt: "hi",
      workspaceDir: os.tmpdir(),
      executionMode: "accept-edits",
    });
    authChild.stderr.write("Not logged in. Run agy auth login first.\n");
    authChild.emit("close", 1);
    await expect(authPromise).rejects.toBeInstanceOf(AgentAuthRequiredError);

    const abortChild = createFakeChild();
    const killerChild = createFakeChild();
    spawnMock.mockReturnValueOnce(abortChild).mockReturnValueOnce(killerChild);
    const controller = new AbortController();
    const abortPromise = adapter.run({
      prompt: "hi",
      workspaceDir: os.tmpdir(),
      executionMode: "accept-edits",
      signal: controller.signal,
    });
    controller.abort();
    await expect(abortPromise).rejects.toBeInstanceOf(AgentExecutionError);
  });
});
