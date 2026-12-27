import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { ReplyTarget } from "../domain/message.js";
import type { ExecutionMode } from "../domain/session.js";
import type { LoggerPort } from "../ports/logger-port.js";

export interface CronJobRecord {
  readonly id: string;
  readonly ownerId: string;
  readonly threadKey: string;
  readonly target: ReplyTarget;
  readonly cronExpr: string;
  readonly prompt: string;
  readonly workspaceDir: string;
  readonly executionMode: ExecutionMode;
  readonly model?: string;
  readonly paused?: boolean;
  readonly createdAt: string;
  readonly lastRunMinute?: string;
}

export interface CreateCronJobInput {
  readonly ownerId: string;
  readonly threadKey: string;
  readonly target: ReplyTarget;
  readonly cronExpr: string;
  readonly prompt: string;
  readonly workspaceDir: string;
  readonly executionMode: ExecutionMode;
  readonly model?: string;
}

interface FieldBounds {
  readonly min: number;
  readonly max: number;
  readonly isDow?: boolean;
}

const CRON_BOUNDS: readonly FieldBounds[] = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12 },
  { min: 0, max: 7, isDow: true },
];

/** Validates a standard 5-field cron expression (`min hour dom mon dow`). */
export function isValidCronExpression(expr: string): boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  return parts.every((field, idx) => validateField(field, CRON_BOUNDS[idx]!));
}

/** Returns true when a 5-field cron expression matches the given local Date. */
export function matchesCron(expr: string, date: Date): boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;

  const values = [
    date.getMinutes(),
    date.getHours(),
    date.getDate(),
    date.getMonth() + 1,
    date.getDay(),
  ];

  return parts.every((field, idx) => fieldMatches(field, values[idx]!, CRON_BOUNDS[idx]!));
}

/**
 * Lightweight file-persisted 5-field cron scheduler (checks every 30s, max 1 run/minute/job).
 * shortcut: local wall-clock 5-field cron only (no per-job timezones or missed-run catch-up).
 */
export class CronScheduler {
  private jobs: Map<string, CronJobRecord> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly filePath: string,
    private readonly onTrigger: (job: CronJobRecord) => Promise<void>,
    private readonly logger: LoggerPort,
    private readonly tickIntervalMs = 30_000,
  ) {}

  start(): void {
    if (this.timer) return;
    void this.tick().catch((err) => {
      this.logger.error("Initial cron tick failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
    this.timer = setInterval(() => {
      void this.tick().catch((err) => {
        this.logger.error("Cron tick failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, this.tickIntervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async list(ownerId: string): Promise<readonly CronJobRecord[]> {
    await this.load();
    return Array.from(this.jobs!.values()).filter((job) => job.ownerId === ownerId);
  }

  async add(input: CreateCronJobInput): Promise<CronJobRecord> {
    if (!isValidCronExpression(input.cronExpr)) {
      throw new Error(`Invalid cron expression "${input.cronExpr}". Expected 5 fields: min hour dom mon dow.`);
    }
    const job: CronJobRecord = {
      id: crypto.randomUUID().slice(0, 8),
      ownerId: input.ownerId,
      threadKey: input.threadKey,
      target: input.target,
      cronExpr: input.cronExpr.trim().replace(/\s+/g, " "),
      prompt: input.prompt.trim(),
      workspaceDir: input.workspaceDir,
      executionMode: input.executionMode,
      ...(input.model ? { model: input.model } : {}),
      createdAt: new Date().toISOString(),
    };
    await this.enqueueWrite(() => {
      this.jobs!.set(job.id, job);
    });
    return job;
  }

  async remove(ownerId: string, id: string): Promise<boolean> {
    let removed = false;
    await this.enqueueWrite(() => {
      const existing = this.jobs!.get(id);
      if (existing && existing.ownerId === ownerId) {
        this.jobs!.delete(id);
        removed = true;
      }
    });
    return removed;
  }

  async setPaused(ownerId: string, id: string, paused: boolean): Promise<boolean> {
    let updated = false;
    await this.enqueueWrite(() => {
      const existing = this.jobs!.get(id);
      if (existing && existing.ownerId === ownerId) {
        this.jobs!.set(id, { ...existing, paused });
        updated = true;
      }
    });
    return updated;
  }

  async tick(now = new Date()): Promise<number> {
    await this.load();
    const key = formatMinuteKey(now);
    const due: CronJobRecord[] = [];

    for (const job of this.jobs!.values()) {
      if (!job.paused && job.lastRunMinute !== key && matchesCron(job.cronExpr, now)) {
        due.push(job);
      }
    }

    if (due.length === 0) {
      return 0;
    }

    await this.enqueueWrite(() => {
      for (const job of due) {
        const current = this.jobs!.get(job.id);
        if (current) {
          this.jobs!.set(job.id, { ...current, lastRunMinute: key });
        }
      }
    });

    for (const job of due) {
      this.logger.info("Triggering cron job", {
        id: job.id,
        ownerId: job.ownerId,
        threadKey: job.threadKey,
        cronExpr: job.cronExpr,
      });
      void this.onTrigger(job).catch((err) => {
        this.logger.error("Scheduled cron job failed", {
          id: job.id,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }

    return due.length;
  }

  private async load(): Promise<void> {
    if (this.jobs) return;
    const loaded = new Map<string, CronJobRecord>();
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      const list = Array.isArray((parsed as { jobs?: unknown })?.jobs)
        ? ((parsed as { jobs: unknown[] }).jobs)
        : [];
      for (const item of list) {
        if (item && typeof item === "object" && typeof (item as CronJobRecord).id === "string") {
          const job = item as CronJobRecord;
          loaded.set(job.id, job);
        }
      }
    } catch (err) {
      if ((err as { code?: string })?.code !== "ENOENT") {
        throw err;
      }
    }
    this.jobs = loaded;
  }

  private enqueueWrite(mutate: () => void): Promise<void> {
    const task = this.writeChain.then(async () => {
      await this.load();
      mutate();
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(
        tmpPath,
        JSON.stringify({ jobs: Array.from(this.jobs!.values()) }, null, 2),
        "utf8",
      );
      await fs.rename(tmpPath, this.filePath);
    });
    this.writeChain = task.catch(() => undefined);
    return task;
  }
}

function validateField(field: string, bounds: FieldBounds): boolean {
  if (!field) return false;
  return field.split(",").every((segment) => {
    const [base, stepStr, extra] = segment.split("/");
    if (extra !== undefined || !base) return false;
    if (stepStr !== undefined) {
      const step = Number(stepStr);
      if (!Number.isInteger(step) || step <= 0) return false;
    }
    if (base === "*") return true;
    const [startStr, endStr, extraDash] = base.split("-");
    if (extraDash !== undefined) return false;
    const start = Number(startStr);
    if (!Number.isInteger(start) || start < bounds.min || start > bounds.max) return false;
    if (endStr === undefined) return true;
    const end = Number(endStr);
    return Number.isInteger(end) && end >= start && end <= bounds.max;
  });
}

function fieldMatches(field: string, value: number, bounds: FieldBounds): boolean {
  return field.split(",").some((segment) => {
    const [base = "", stepStr] = segment.split("/");
    const step = stepStr ? Number(stepStr) : 1;

    if (base === "*") {
      return (value - bounds.min) % step === 0;
    }

    const [startStr, endStr] = base.split("-");
    let start = Number(startStr);
    if (bounds.isDow && start === 7) start = 0;

    if (endStr === undefined) {
      return value === start;
    }

    let end = Number(endStr);
    if (bounds.isDow && end === 7) end = 6;
    return value >= start && value <= end && (value - start) % step === 0;
  });
}

function formatMinuteKey(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
