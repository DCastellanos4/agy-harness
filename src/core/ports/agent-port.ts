import type { ExecutionMode } from "../domain/session.js";

export type ReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";

/** Input payload sent from the Core to any AgentPort implementation. */
export interface AgentRunInput {
  readonly prompt: string;
  readonly conversationId?: string;
  readonly workspaceDir: string;
  readonly executionMode: ExecutionMode;
  readonly model?: string;
  readonly effort?: ReasoningEffort;
  /** Optional isolated home directory for per-user Antigravity profiles. */
  readonly agyHome?: string;
  readonly signal?: AbortSignal;
}

/** Tool or command permission denied automatically in headless execution. */
export interface AgentDeniedAction {
  readonly action: string;
  readonly displayName: string;
}

/** Streaming telemetry events emitted by an AgentPort during execution. */
export type AgentEvent =
  | { readonly type: "init"; readonly conversationId: string }
  | { readonly type: "thinking"; readonly delta: string }
  | { readonly type: "text"; readonly delta: string }
  | { readonly type: "tool_call"; readonly name: string }
  | { readonly type: "result"; readonly conversationId?: string; readonly text: string };

/** Token accounting summary returned after an agent turn completes. */
export interface AgentUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
}

/** Final output returned by an AgentPort turn. */
export interface AgentRunOutput {
  readonly conversationId: string;
  readonly text: string;
  readonly deniedActions?: readonly AgentDeniedAction[];
  readonly usage?: AgentUsage;
}

/** Health check result returned by an AgentPort implementation. */
export interface AgentHealthStatus {
  readonly ok: boolean;
  readonly detail: string;
}

/** Driven Port abstracting the underlying AI agent runtime (Antigravity CLI, SDK, OpenCode, etc.). */
export interface AgentPort {
  readonly name: string;
  run(input: AgentRunInput, onEvent?: (event: AgentEvent) => void): Promise<AgentRunOutput>;
  healthCheck?(): Promise<AgentHealthStatus>;
}
