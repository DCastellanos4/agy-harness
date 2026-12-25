import type { ExecutionMode, SessionRecord } from "../domain/session.js";

/** Driven Port for persisting thread sessions and per-user preferred modes. */
export interface SessionStorePort {
  get(threadKey: string): Promise<SessionRecord | null>;
  save(record: SessionRecord): Promise<void>;
  delete(threadKey: string): Promise<void>;
  list(): Promise<readonly SessionRecord[]>;
  getPreferredMode?(ownerId: string): Promise<ExecutionMode | null>;
  setPreferredMode?(ownerId: string, mode: ExecutionMode): Promise<void>;
}
