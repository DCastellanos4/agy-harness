import fs from "node:fs/promises";
import path from "node:path";
import type { SessionRecord } from "../../../core/domain/session.js";
import type { SessionStorePort } from "../../../core/ports/session-store-port.js";

/**
 * Lightweight atomic JSON file persistence for channel-thread sessions.
 * Keeps an in-memory map for fast reads and serializes disk writes safely.
 */
export class JsonSessionStore implements SessionStorePort {
  private cache: Map<string, SessionRecord> | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async get(threadKey: string): Promise<SessionRecord | null> {
    const map = await this.load();
    return map.get(threadKey) ?? null;
  }

  async save(record: SessionRecord): Promise<void> {
    await this.enqueueWrite(async (map) => {
      map.set(record.threadKey, record);
    });
  }

  async delete(threadKey: string): Promise<void> {
    await this.enqueueWrite(async (map) => {
      map.delete(threadKey);
    });
  }

  async list(): Promise<readonly SessionRecord[]> {
    const map = await this.load();
    return Array.from(map.values());
  }

  private async load(): Promise<Map<string, SessionRecord>> {
    if (this.cache) {
      return this.cache;
    }

    const map = new Map<string, SessionRecord>();
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (isValidSessionRecord(item)) {
            map.set(item.threadKey, item);
          }
        }
      }
    } catch (err) {
      if (!isEnoent(err)) {
        throw err;
      }
    }

    this.cache = map;
    return map;
  }

  private enqueueWrite(mutate: (map: Map<string, SessionRecord>) => Promise<void> | void): Promise<void> {
    const task = this.writeChain.then(async () => {
      const map = await this.load();
      await mutate(map);
      await this.flush(map);
    });
    this.writeChain = task.catch(() => undefined);
    return task;
  }

  private async flush(map: Map<string, SessionRecord>): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    const payload = JSON.stringify(Array.from(map.values()), null, 2);
    await fs.writeFile(tmpPath, payload, "utf8");
    await fs.rename(tmpPath, this.filePath);
  }
}

function isValidSessionRecord(value: unknown): value is SessionRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (
    typeof record.threadKey !== "string" ||
    typeof record.executionMode !== "string" ||
    typeof record.workspaceDir !== "string"
  ) {
    return false;
  }
  if (typeof record.ownerId !== "string") {
    record.ownerId = "owner";
  }
  return true;
}

function isEnoent(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "ENOENT";
}
