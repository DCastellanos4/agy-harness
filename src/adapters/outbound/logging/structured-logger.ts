import fsSync from "node:fs";
import path from "node:path";
import type { LogLevel, LogMeta, LoggerPort } from "../../../core/ports/logger-port.js";

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const SECRET_RE =
  /(\b\d{7,}:[A-Za-z0-9_-]{20,}\b|\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{25,}\b|\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,})/gi;

export interface StructuredLoggerOptions {
  readonly level?: LogLevel;
  readonly logFilePath?: string;
  readonly maxFileBytes?: number;
  readonly maxBackups?: number;
  readonly writeToConsole?: boolean;
  readonly scope?: string;
}

/**
 * Zero-dependency structured logger writing formatted lines to console and a rotating log file.
 * Redacts Telegram-style bot tokens automatically before emitting.
 */
export class StructuredLogger implements LoggerPort {
  private readonly level: LogLevel;
  private readonly logFilePath?: string;
  private readonly maxFileBytes: number;
  private readonly maxBackups: number;
  private readonly writeToConsole: boolean;
  private readonly scope: string;
  private dirPrepared = false;

  constructor(private readonly options: StructuredLoggerOptions = {}) {
    this.level = options.level ?? "info";
    this.logFilePath = options.logFilePath;
    this.maxFileBytes = options.maxFileBytes ?? 5 * 1024 * 1024;
    this.maxBackups = options.maxBackups ?? 3;
    this.writeToConsole = options.writeToConsole ?? true;
    this.scope = options.scope ?? "app";
  }

  child(scope: string): LoggerPort {
    return new StructuredLogger({
      ...this.options,
      scope: this.scope === "app" ? scope : `${this.scope}.${scope}`,
    });
  }

  debug(message: string, meta?: LogMeta): void {
    this.emit("debug", message, meta);
  }

  info(message: string, meta?: LogMeta): void {
    this.emit("info", message, meta);
  }

  warn(message: string, meta?: LogMeta): void {
    this.emit("warn", message, meta);
  }

  error(message: string, meta?: LogMeta): void {
    this.emit("error", message, meta);
  }

  private emit(level: LogLevel, message: string, meta?: LogMeta): void {
    if (LEVEL_RANK[level] < LEVEL_RANK[this.level]) {
      return;
    }

    const timestamp = new Date().toISOString();
    const levelLabel = level.toUpperCase().padEnd(5, " ");
    const safeMessage = redactSecrets(message);
    const metaSuffix = meta && Object.keys(meta).length > 0 ? ` ${redactSecrets(safeStringify(meta))}` : "";
    const line = `${timestamp} [${levelLabel}] [${this.scope}] ${safeMessage}${metaSuffix}`;

    if (this.writeToConsole) {
      if (level === "error") {
        console.error(line);
      } else if (level === "warn") {
        console.warn(line);
      } else {
        console.log(line);
      }
    }

    if (this.logFilePath) {
      this.appendToFile(line);
    }
  }

  private appendToFile(line: string): void {
    if (!this.logFilePath) return;
    try {
      if (!this.dirPrepared) {
        fsSync.mkdirSync(path.dirname(this.logFilePath), { recursive: true });
        this.dirPrepared = true;
      }
      this.rotateIfNeeded();
      fsSync.appendFileSync(this.logFilePath, `${line}\n`, "utf8");
    } catch {
      // Never crash the daemon if log disk write fails.
    }
  }

  private rotateIfNeeded(): void {
    if (!this.logFilePath || !fsSync.existsSync(this.logFilePath)) {
      return;
    }
    const stat = fsSync.statSync(this.logFilePath);
    if (stat.size < this.maxFileBytes) {
      return;
    }

    for (let i = this.maxBackups; i >= 1; i -= 1) {
      const src = i === 1 ? this.logFilePath : `${this.logFilePath}.${i - 1}`;
      const dst = `${this.logFilePath}.${i}`;
      if (fsSync.existsSync(src)) {
        if (i === this.maxBackups && fsSync.existsSync(dst)) {
          fsSync.unlinkSync(dst);
        }
        fsSync.renameSync(src, dst);
      }
    }
  }
}

export function createSilentLogger(): LoggerPort {
  return new StructuredLogger({ level: "error", writeToConsole: false });
}

function redactSecrets(text: string): string {
  return text.replace(SECRET_RE, "[REDACTED_TOKEN]");
}

function safeStringify(meta: LogMeta): string {
  try {
    return JSON.stringify(meta);
  } catch {
    return "[unserializable-meta]";
  }
}
