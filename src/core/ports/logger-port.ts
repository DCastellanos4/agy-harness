export type LogLevel = "debug" | "info" | "warn" | "error";

export type LogMeta = Readonly<Record<string, unknown>>;

/** Structured logging port used across Core and Adapters. */
export interface LoggerPort {
  debug(message: string, meta?: LogMeta): void;
  info(message: string, meta?: LogMeta): void;
  warn(message: string, meta?: LogMeta): void;
  error(message: string, meta?: LogMeta): void;
  child(scope: string): LoggerPort;
}
