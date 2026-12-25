/** Execution/permission mode forwarded to the underlying agent adapter. */
export type ExecutionMode = "accept-edits" | "auto" | "plan" | "bypass";

export const EXECUTION_MODES: readonly ExecutionMode[] = [
  "accept-edits",
  "auto",
  "plan",
  "bypass",
] as const;

/** Parses user-supplied mode strings (including `yolo` / `dangerously-skip-permissions` aliases). */
export function parseExecutionMode(raw: string): ExecutionMode | null {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "accept-edits" || normalized === "accept_edits") return "accept-edits";
  if (normalized === "auto") return "auto";
  if (normalized === "plan") return "plan";
  if (
    normalized === "bypass" ||
    normalized === "yolo" ||
    normalized === "dangerously-skip-permissions"
  ) {
    return "bypass";
  }
  return null;
}

/** Persisted mapping between a user/channel thread and an agent conversation. */
export interface SessionRecord {
  readonly threadKey: string;
  readonly ownerId: string;
  readonly conversationId?: string;
  readonly executionMode: ExecutionMode;
  readonly workspaceDir: string;
  readonly model?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}
