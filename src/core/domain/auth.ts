import type { ExecutionMode } from "./session.js";

/**
 * Authorized user identity and isolated execution sandbox boundaries.
 * Ensures each person can only access their own workspaces, modes, and agent sessions.
 */
export interface Principal {
  readonly id: string;
  readonly workspaceDir: string;
  /** Optional list of root directories this user may switch to with /workspace. */
  readonly allowedWorkspaces?: readonly string[];
  readonly allowedModes: readonly ExecutionMode[];
  readonly defaultMode?: ExecutionMode;
  /** Optional isolated HOME/USERPROFILE directory for per-user Antigravity auth/agents. */
  readonly agyHome?: string;
}
