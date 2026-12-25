import { describe, expect, it } from "vitest";
import {
  AntigravityStreamParser,
  classifyAntigravityError,
} from "../../src/adapters/outbound/antigravity/stream-parser.js";
import type { AgentEvent } from "../../src/core/ports/agent-port.js";

describe("AntigravityStreamParser", () => {
  it("buffers partial NDJSON chunks and extracts conversationId, text, and usage", () => {
    const parser = new AntigravityStreamParser();
    const events: AgentEvent[] = [];

    const chunk1 = '{"event":"init","conversation_id":"conv-123"}\n{"event":"step_update","step_update":{"step_type":"agent_response","text_de';
    const chunk2 = 'lta":"Hello "}}\n{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"world!"}}\n';
    const chunk3 = '{"event":"result","result":{"status":"SUCCESS","response":"Hello world!","usage":{"input_tokens":100,"output_tokens":25,"cache_read_tokens":50}}}';

    parser.push(chunk1, (e) => events.push(e));
    parser.push(chunk2, (e) => events.push(e));
    parser.push(chunk3, (e) => events.push(e));

    const result = parser.finish((e) => events.push(e));

    expect(result.conversationId).toBe("conv-123");
    expect(result.text).toBe("Hello world!");
    expect(result.status).toBe("SUCCESS");
    expect(result.usage).toEqual({
      inputTokens: 100,
      outputTokens: 25,
      cachedInputTokens: 50,
    });
    expect(events.map((e) => e.type)).toEqual(["init", "text", "text", "result"]);
  });

  it("extracts denied_actions when headless permission checks block a tool", () => {
    const parser = new AntigravityStreamParser();
    parser.push(
      '{"event":"init","conversation_id":"conv-99"}\n' +
        '{"event":"result","result":{"conversation_id":"conv-99","status":"SUCCESS","response":"","denied_actions":[{"action":"command","display_name":"RunCommand"}]}}\n',
    );
    const result = parser.finish();
    expect(result.text).toBe("");
    expect(result.deniedActions).toEqual([{ action: "command", displayName: "RunCommand" }]);
  });

  it("classifies auth, rate limit, and unrecoverable session errors", () => {
    expect(classifyAntigravityError("Not logged in. Please authenticate.")).toEqual({
      kind: "auth",
    });
    expect(classifyAntigravityError("429 quota exceeded. Resets in 45 minutes.")).toEqual({
      kind: "rate_limit",
      retryAfter: "45 minutes",
    });
    expect(classifyAntigravityError("Error: conversation not found")).toEqual({
      kind: "unrecoverable_session",
    });
  });
});
