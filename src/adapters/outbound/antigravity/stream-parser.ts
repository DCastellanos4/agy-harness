import type {
  AgentDeniedAction,
  AgentEvent,
  AgentUsage,
} from "../../../core/ports/agent-port.js";

const AUTH_ERROR_RE =
  /(?:not\s+(?:logged\s+in|authenticated)|please\s+(?:log\s+in|authenticate)|login\s+required|requires\s+login|unauthorized|\b401\b|authentication\s+(?:failed|required)|invalid\s+(?:oauth\s+)?(?:token|credentials)|token\s+expired|run\s+`?agy\s+auth(?:\s+login)?`?\s+first)/i;

const RATE_LIMIT_RE =
  /(?:rate[-\s]?limit(?:ed)?|too\s+many\s+requests|\b429\b|quota\s+exceeded|usage\s+limit\s+reached|5[-\s]?hour\s+limit\s+reached|weekly\s+limit\s+reached|out\s+of\s+quota|capacity\s+exceeded|resource_exhausted)/i;

const UNRECOVERABLE_SESSION_RE =
  /(?:unknown\s+conversation|conversation(?:\s+.*?)?\s+not\s+found|invalid\s+conversation\s+id|session\s+corrupted|failed\s+to\s+resume|cannot\s+resume)/i;

const RESET_TIME_RE =
  /(?:resets?\s+(?:at\s+|in\s+)?([^\n()]+?)(?:\s*\(([^)]+)\))?)(?:[.!]|\n|$)/i;

export interface ParsedStreamState {
  readonly conversationId: string | null;
  readonly text: string;
  readonly errorMessage: string | null;
  readonly status: "SUCCESS" | "ERROR" | "ACTIVE" | null;
  readonly deniedActions: readonly AgentDeniedAction[];
  readonly usage?: AgentUsage;
}

export function classifyAntigravityError(rawText: string): {
  kind: "auth" | "rate_limit" | "unrecoverable_session" | "other";
  retryAfter?: string;
} {
  if (AUTH_ERROR_RE.test(rawText)) {
    return { kind: "auth" };
  }
  if (UNRECOVERABLE_SESSION_RE.test(rawText)) {
    return { kind: "unrecoverable_session" };
  }
  if (RATE_LIMIT_RE.test(rawText)) {
    const match = RESET_TIME_RE.exec(rawText);
    return {
      kind: "rate_limit",
      retryAfter: match?.[1]?.trim(),
    };
  }
  return { kind: "other" };
}

/**
 * Incremental NDJSON parser for `agy --output-format stream-json`.
 * Buffers incomplete trailing lines across chunk boundaries.
 */
export class AntigravityStreamParser {
  private remainder = "";
  private conversationId: string | null = null;
  private readonly textChunks: string[] = [];
  private finalResultText = "";
  private errorMessage: string | null = null;
  private status: "SUCCESS" | "ERROR" | "ACTIVE" | null = null;
  private readonly deniedActions: AgentDeniedAction[] = [];
  private finalUsage: AgentUsage | undefined;

  push(chunk: string, onEvent?: (event: AgentEvent) => void): void {
    const combined = this.remainder + chunk;
    const lines = combined.split(/\r?\n/);
    this.remainder = lines.pop() ?? "";

    for (const line of lines) {
      this.processLine(line, onEvent);
    }
  }

  finish(onEvent?: (event: AgentEvent) => void): ParsedStreamState {
    if (this.remainder.trim()) {
      this.processLine(this.remainder, onEvent);
      this.remainder = "";
    }

    const combinedText = this.finalResultText || this.textChunks.join("");
    return {
      conversationId: this.conversationId,
      text: combinedText.trim(),
      errorMessage: this.errorMessage,
      status: this.status,
      deniedActions: this.deniedActions,
      ...(this.finalUsage ? { usage: this.finalUsage } : {}),
    };
  }

  private processLine(rawLine: string, onEvent?: (event: AgentEvent) => void): void {
    const line = rawLine.trim();
    if (!line) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;

    const eventType = readString(parsed.event);
    const topConvId = readString(parsed.conversation_id);
    if (topConvId) {
      this.conversationId = topConvId;
    }

    if (eventType === "init" && this.conversationId) {
      onEvent?.({ type: "init", conversationId: this.conversationId });
    }

    if (eventType === "step_update" && isRecord(parsed.step_update)) {
      const step = parsed.step_update;
      const stepConvId = readString(step.conversation_id);
      if (stepConvId) {
        this.conversationId = stepConvId;
      }

      const stepType = readString(step.step_type);
      const stepState = readString(step.state).toUpperCase();
      const delta = typeof step.text_delta === "string" ? step.text_delta : "";
      const staticText = typeof step.text === "string" ? step.text : "";

      if (stepType === "agent_response") {
        const content = delta || staticText;
        if (content) {
          this.textChunks.push(content);
          onEvent?.({ type: "text", delta: content });
        }
      } else if (stepType === "thinking") {
        const thought = delta || staticText;
        if (thought) {
          onEvent?.({ type: "thinking", delta: thought });
        }
      } else if (stepType === "tool_call" || stepType === "tool") {
        if (stepState === "ACTIVE" || stepType === "tool_call") {
          const toolName = readString(step.tool_name) || readString(step.name) || "tool";
          onEvent?.({ type: "tool_call", name: toolName });
        }
      }

      const stepErr = readString(step.error_message);
      if ((stepState === "ERROR" || stepState === "FAILED") && stepErr) {
        this.errorMessage = stepErr;
      }
    }

    if (eventType === "result" || isRecord(parsed.result)) {
      const resultObj = isRecord(parsed.result) ? parsed.result : parsed;
      const resConvId = readString(resultObj.conversation_id);
      if (resConvId) {
        this.conversationId = resConvId;
      }

      const status = readString(resultObj.status).toUpperCase();
      if (status === "SUCCESS" || status === "ERROR" || status === "ACTIVE") {
        this.status = status;
      }

      const responseText =
        readRawString(resultObj.response) ??
        readRawString(resultObj.text) ??
        readRawString(parsed.response) ??
        readRawString(parsed.text) ??
        "";
      if (responseText) {
        this.finalResultText = responseText;
      }

      if (Array.isArray(resultObj.denied_actions)) {
        for (const item of resultObj.denied_actions) {
          if (!isRecord(item)) continue;
          const action = readString(item.action) || "unknown";
          const displayName = readString(item.display_name) || action;
          this.deniedActions.push({ action, displayName });
        }
      }

      const err = readString(resultObj.error_message) || readString(resultObj.error);
      if (err) {
        this.errorMessage = err;
      }

      if (isRecord(resultObj.usage)) {
        const cachedTokens =
          typeof resultObj.usage.cache_read_tokens === "number"
            ? resultObj.usage.cache_read_tokens
            : typeof resultObj.usage.cache_read_input_tokens === "number"
              ? resultObj.usage.cache_read_input_tokens
              : undefined;
        this.finalUsage = {
          inputTokens: readNumber(resultObj.usage.input_tokens),
          outputTokens: readNumber(resultObj.usage.output_tokens),
          ...(cachedTokens !== undefined ? { cachedInputTokens: cachedTokens } : {}),
        };
      }

      onEvent?.({
        type: "result",
        ...(this.conversationId ? { conversationId: this.conversationId } : {}),
        text: (this.finalResultText || this.textChunks.join("")).trim(),
      });
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function readRawString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
