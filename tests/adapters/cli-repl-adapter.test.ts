import readline from "node:readline";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CliReplAdapter } from "../../src/adapters/inbound/cli-repl-adapter.js";
import type { IncomingMessage } from "../../src/core/domain/message.js";

describe("CliReplAdapter", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reads stdin lines into cli IncomingMessages and writes agent replies to stdout", async () => {
    const fakeIn = new PassThrough();
    const fakeOut = new PassThrough();
    const realCreateInterface = readline.createInterface.bind(readline);
    vi.spyOn(readline, "createInterface").mockImplementation(() =>
      realCreateInterface({ input: fakeIn, output: fakeOut, terminal: false }),
    );
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    const adapter = new CliReplAdapter({ threadId: "local-test" });
    const received: IncomingMessage[] = [];
    await adapter.start(async (msg) => {
      received.push(msg);
    });

    fakeIn.write("   \n");
    fakeIn.write("check repo\n");
    await new Promise((r) => setTimeout(r, 20));

    expect(received).toHaveLength(1);
    expect(received[0]?.senderId).toBe("local-owner");
    expect(received[0]?.target).toEqual({ channel: "cli", threadId: "local-test" });
    expect(received[0]?.text).toBe("check repo");

    await adapter.sendMessage(
      { channel: "cli", threadId: "local-test" },
      { text: "All green", attachments: [{ path: "/tmp/out.png" }] },
    );

    const output = stdoutSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(output).toContain("agent>\nAll green\n");
    expect(output).toContain("[attachment] /tmp/out.png");

    await adapter.stop();
  });
});
