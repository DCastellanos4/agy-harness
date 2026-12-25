import fs from "node:fs/promises";
import path from "node:path";
import { parseExecutionMode, type ExecutionMode, type SessionRecord } from "../../../core/domain/session.js";
import type { SessionStorePort } from "../../../core/ports/session-store-port.js";

interface PersistedStorePayload {
  readonly sessions: SessionRecord[];
  readonly userModes: Record<string, ExecutionMode>;
}

/**
 * Lightweight atomic JSON file persistence for channel-thread sessions and per-user preferred modes.
 * Keeps in-memory caches for fast reads and serializes disk writes safely.
 */
export class JsonSessionStore implements SessionStorePort {
  private sessions: Map<string, SessionRecord> | null = null;
  private userModes: Map<string, ExecutionMode> | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async get(threadKey: string): Promise<SessionRecord | null> {
    await this.load();
    return this.sessions!.get(threadKey) ?? null;
  }

  async save(record: SessionRecord): Promise<void> {
    await this.enqueueWrite(() => {
      this.sessions!.set(record.threadKey, record);
    });
  }

  async delete(threadKey: string): Promise<void> {
    await this.enqueueWrite(() => {
      this.sessions!.delete(threadKey);
    });
  }

  async list(): Promise<readonly SessionRecord[]> {
    await this.load();
    return Array.from(this.sessions!.values());
  }

  async getPreferredMode(ownerId: string): Promise<ExecutionMode | null> {
    await this.load();
    return this.userModes!.get(ownerId) ?? null;
  }

  async setPreferredMode(ownerId: string, mode: ExecutionMode): Promise<void> {
    await this.enqueueWrite(() => {
      this.userModes!.set(ownerId, mode);
    });
  }

  private async load(): Promise<void> {
    if (this.sessions && this.userModes) {
      return;
    }

    const sessions = new Map<string, SessionRecord>();
    const userModes = new Map<string, ExecutionMode>();

    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);

      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (isValidSessionRecord(item)) {
            sessions.set(item.threadKey, item);
          }
        }
      } else if (typeof parsed === "object" && parsed !== null) {
        const obj = parsed as Partial<PersistedStorePayload>;
        if (Array.isArray(obj.sessions)) {
          for (const item of obj.sessions) {
            if (isValidSessionRecord(item)) {
              sessions.set(item.threadKey, item);
            }
          }
        }
        if (obj.userModes && typeof obj.userModes === "object") {
          for (const [ownerId, rawMode] of Object.entries(obj.userModes)) {
            if (typeof rawMode === "string") {
              const mode = parseExecutionMode(rawMode);
              if (mode) userModes.set(ownerId, mode);
            }
          }
        }
      }
    } catch (err) {
      if (!isEnoent(err)) {
        throw err;
      }
    }

    this.sessions = sessions;
    this.userModes = userModes;
  }

  private enqueueWrite(mutate: () => Promise<void> | void): Promise<void> {
    const task = this.writeChain.then(async () => {
      await this.load();
      await mutate();
      await this.flush();
    });
    this.writeChain = task.catch(() => undefined);
    return task;
  }

  private async flush(): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    const payload: PersistedStorePayload = {
      sessions: Array.from(this.sessions!.values()),
      userModes: Object.fromEntries(this.userModes!.entries()),
    };
    await fs.writeFile(tmpPath, JSON.stringify(payload, null, 2), "utf8");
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
