import type { SessionRecord } from "../domain/session.js";

/** Driven Port for persisting thread-to-conversation session mappings. */
export interface SessionStorePort {
  get(threadKey: string): Promise<SessionRecord | null>;
  save(record: SessionRecord): Promise<void>;
  delete(threadKey: string): Promise<void>;
  list(): Promise<readonly SessionRecord[]>;
}
