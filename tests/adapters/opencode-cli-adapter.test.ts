import { EventEmitter } from "node:events";
import os from "node:os";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AgentExecutionError,
  AgentSessionUnrecoverableError,
} from "../../src/core/domain/errors.js";

const spawnMock = vi.fn();

vi.mock("node:child_process", () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
}));

import {
  OpenCodeCliAdapter,
  OpenCodeStreamParser,
  buildOpenCodeArgs,
} from "../../src/adapters/outbound/opencode/opencode-cli-adapter.js";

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
  child.pid = 7777;
  child.killed = false;
  child.kill = vi.fn(() => {
    child.killed = true;
    return true;
  });
  return child;
}

describe("OpenCodeCliAdapter", () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  it("builds args for plan/accept-edits and bypass modes", () => {
    expect(
      buildOpenCodeArgs({
        prompt: "--help",
        workspaceDir: "/repo",
        executionMode: "plan",
      }),
    ).toEqual(["run", "--format", "json", "--", "--help"]);

    expect(
      buildOpenCodeArgs({
        prompt: "Fix bug",
        conversationId: "ses_123",
        workspaceDir: "/repo",
        executionMode: "bypass",
        model: "anthropic/claude-sonnet-5-5",
      }),
    ).toEqual([
      "run",
      "--format",
      "json",
      "--auto",
      "--session",
      "ses_123",
      "--model",
      "anthropic/claude-sonnet-5-5",
      "--",
      "Fix bug",
    ]);
  });

  it("parses JSONL stream across chunk boundaries", () => {
    const parser = new OpenCodeStreamParser();
    const seenEvents: string[] = [];

    parser.push('{"type":"step_start","sessionID":"ses_abc"}\n{"type":"text","part":{"ty', (e) =>
      seenEvents.push(e.type),
    );
    parser.push('pe":"text","text":"Hello "}}\n{"type":"text","part":{"type":"tool","tool":"bash"}}\n', (e) =>
      seenEvents.push(e.type),
    );
    parser.push('{"type":"text","part":{"type":"text","text":"OpenCode!"}}\n', (e) =>
      seenEvents.push(e.type),
    );

    const finished = parser.finish();
    expect(finished).toEqual({
      sessionId: "ses_abc",
      text: "Hello OpenCode!",
      errorMessage: null,
    });
    expect(seenEvents).toEqual(["init", "text", "tool_call", "text"]);
  });

  it("runs subprocess and maps unrecoverable session errors", async () => {
    const okChild = createFakeChild();
    spawnMock.mockReturnValueOnce(okChild);

    const adapter = new OpenCodeCliAdapter({ opencodePath: process.execPath });
    const okPromise = adapter.run({
      prompt: "hi",
      workspaceDir: os.tmpdir(),
      executionMode: "bypass",
    });

    okChild.stdout.write('{"sessionID":"ses_ok","part":{"type":"text","text":"Done."}}\n');
    okChild.stdout.end();
    okChild.emit("close", 0);

    await expect(okPromise).resolves.toEqual({ conversationId: "ses_ok", text: "Done." });

    const errChild = createFakeChild();
    spawnMock.mockReturnValueOnce(errChild);
    const errPromise = adapter.run({
      prompt: "hi",
      conversationId: "ses_missing",
      workspaceDir: os.tmpdir(),
      executionMode: "bypass",
    });
    errChild.stderr.write("Error: session not found\n");
    errChild.emit("close", 1);
    await expect(errPromise).rejects.toBeInstanceOf(AgentSessionUnrecoverableError);

    const crashChild = createFakeChild();
    spawnMock.mockReturnValueOnce(crashChild);
    const crashPromise = adapter.run({
      prompt: "hi",
      workspaceDir: os.tmpdir(),
      executionMode: "plan",
    });
    crashChild.stderr.write("unexpected failure\n");
    crashChild.emit("close", 2);
    await expect(crashPromise).rejects.toBeInstanceOf(AgentExecutionError);
  });
});
