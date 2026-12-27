import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseExecutionMode, type ExecutionMode } from "../core/domain/session.js";
import type { ReasoningEffort } from "../core/ports/agent-port.js";
import type { LogLevel } from "../core/ports/logger-port.js";

/** Resolves the repository root regardless of the caller's working directory. */
export function resolveProjectRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..");
}

export type AgentEngine = "agy" | "opencode";

export interface AppConfig {
  readonly projectRoot: string;
  readonly agentEngine: AgentEngine;
  readonly agyPath?: string;
  readonly opencodePath?: string;
  readonly defaultExecutionMode: ExecutionMode;
  readonly defaultModel?: string;
  readonly defaultEffort?: ReasoningEffort;
  readonly timeoutMs: number;
  readonly defaultWorkspaceDir: string;
  readonly sessionStorePath: string;
  readonly cronStorePath: string;
  readonly usersConfigPath?: string;
  readonly maxRequestsPerMinute: number;
  readonly logLevel: LogLevel;
  readonly logFilePath: string;
  readonly pidFilePath: string;
  readonly attachmentsDir: string;
  readonly daemonMode: boolean;
  readonly enableCliRepl: boolean;
  readonly telegramBotToken?: string;
  readonly telegramAllowlist: readonly string[];
  readonly discordBotToken?: string;
  readonly discordAllowlist: readonly string[];
  readonly enableWhatsapp: boolean;
  readonly whatsappAuthDir: string;
  readonly whatsappAllowlist: readonly string[];
  readonly emailAddress?: string;
  readonly emailAppPassword?: string;
  readonly emailImapHost: string;
  readonly emailImapPort: number;
  readonly emailSmtpHost: string;
  readonly emailSmtpPort: number;
  readonly emailSubjectPrefix?: string;
  readonly emailPollIntervalMs: number;
  readonly gmailAllowlist: readonly string[];
}

const VALID_EFFORTS = new Set<ReasoningEffort>(["low", "medium", "high", "xhigh", "max"]);
const VALID_LOG_LEVELS = new Set<LogLevel>(["debug", "info", "warn", "error"]);

/** Loads `.env` if present without overriding already-set process environment variables. */
export function loadDotEnvFile(
  envPath = path.join(resolveProjectRoot(), ".env"),
): void {
  if (!fsSync.existsSync(envPath)) return;
  const content = fsSync.readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith("\"") && value.endsWith("\"")) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv.slice(2),
): AppConfig {
  const projectRoot = resolveProjectRoot();
  const yoloFlag =
    argv.includes("--yolo") ||
    argv.includes("--bypass") ||
    argv.includes("--dangerously-skip-permissions");
  const rawMode = yoloFlag ? "bypass" : env.AGY_DEFAULT_MODE?.trim() || "bypass";
  const parsedMode = parseExecutionMode(rawMode);
  if (!parsedMode) {
    throw new Error(
      `Invalid AGY_DEFAULT_MODE "${rawMode}". Expected accept-edits, auto, plan, or bypass.`,
    );
  }

  const rawEffort = env.AGY_EFFORT?.trim().toLowerCase();
  let defaultEffort: ReasoningEffort | undefined;
  if (rawEffort) {
    if (!VALID_EFFORTS.has(rawEffort as ReasoningEffort)) {
      throw new Error(
        `Invalid AGY_EFFORT "${rawEffort}". Expected low, medium, high, xhigh, or max.`,
      );
    }
    defaultEffort = rawEffort as ReasoningEffort;
  }

  const rawLogLevel = (env.LOG_LEVEL?.trim().toLowerCase() || "info") as LogLevel;
  if (!VALID_LOG_LEVELS.has(rawLogLevel)) {
    throw new Error(`Invalid LOG_LEVEL "${rawLogLevel}". Expected debug, info, warn, or error.`);
  }

  const timeoutMs = parseNonNegativeInt(env.AGY_TIMEOUT_MS, 300_000);
  const maxRequestsPerMinute = parseNonNegativeInt(env.RATE_LIMIT_PER_MINUTE, 30);
  const workspaceRaw = env.DEFAULT_WORKSPACE?.trim();
  const defaultWorkspaceDir = workspaceRaw ? path.resolve(projectRoot, workspaceRaw) : projectRoot;
  const sessionStorePath = path.resolve(
    projectRoot,
    env.SESSION_STORE_PATH?.trim() || "./data/sessions.json",
  );
  const cronStorePath = path.resolve(
    projectRoot,
    env.CRON_STORE_PATH?.trim() || "./data/crons.json",
  );
  const logFilePath = path.resolve(
    projectRoot,
    env.LOG_FILE?.trim() || "./data/logs/harness.log",
  );
  const pidFilePath = path.resolve(projectRoot, env.PID_FILE?.trim() || "./data/harness.pid");
  const attachmentsDir = path.resolve(
    projectRoot,
    env.ATTACHMENTS_DIR?.trim() || "./data/attachments",
  );
  const whatsappAuthDir = path.resolve(
    projectRoot,
    env.WHATSAPP_AUTH_DIR?.trim() || "./data/whatsapp-auth",
  );

  const explicitUsersPath = env.USERS_CONFIG_PATH?.trim();
  const defaultUsersPath = path.join(projectRoot, "users.json");
  const usersConfigPath = explicitUsersPath
    ? path.resolve(projectRoot, explicitUsersPath)
    : fsSync.existsSync(defaultUsersPath)
      ? defaultUsersPath
      : undefined;

  const daemonMode = argv.includes("--daemon") || parseBool(env.DAEMON_MODE, false);
  const emailAddress = (env.EMAIL_ADDRESS ?? env.GMAIL_ADDRESS)?.trim() || undefined;
  const emailAppPassword =
    (env.EMAIL_APP_PASSWORD ?? env.GMAIL_APP_PASSWORD)?.replace(/\s+/g, "") || undefined;
  const emailSubjectPrefix = env.EMAIL_SUBJECT_PREFIX?.trim() || undefined;

  const agentArg = argv.find((a) => a.startsWith("--agent="))?.slice("--agent=".length);
  const rawAgent = (agentArg ?? env.AGENT_ENGINE ?? "agy").trim().toLowerCase();
  if (rawAgent !== "agy" && rawAgent !== "opencode") {
    throw new Error(`Invalid AGENT_ENGINE "${rawAgent}". Expected agy or opencode.`);
  }

  return {
    projectRoot,
    agentEngine: rawAgent,
    ...(env.AGY_PATH?.trim() ? { agyPath: env.AGY_PATH.trim() } : {}),
    ...(env.OPENCODE_PATH?.trim() ? { opencodePath: env.OPENCODE_PATH.trim() } : {}),
    defaultExecutionMode: parsedMode,
    ...(env.AGY_MODEL?.trim() ? { defaultModel: env.AGY_MODEL.trim() } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
    timeoutMs,
    defaultWorkspaceDir,
    sessionStorePath,
    cronStorePath,
    ...(usersConfigPath ? { usersConfigPath } : {}),
    maxRequestsPerMinute,
    logLevel: rawLogLevel,
    logFilePath,
    pidFilePath,
    attachmentsDir,
    daemonMode,
    enableCliRepl: daemonMode ? false : parseBool(env.ENABLE_CLI_REPL, true),
    ...(env.TELEGRAM_BOT_TOKEN?.trim()
      ? { telegramBotToken: env.TELEGRAM_BOT_TOKEN.trim() }
      : {}),
    telegramAllowlist: parseCsv(env.ALLOWLIST_TELEGRAM),
    ...(env.DISCORD_BOT_TOKEN?.trim()
      ? { discordBotToken: env.DISCORD_BOT_TOKEN.trim() }
      : {}),
    discordAllowlist: parseCsv(env.ALLOWLIST_DISCORD),
    enableWhatsapp: parseBool(env.ENABLE_WHATSAPP, false),
    whatsappAuthDir,
    whatsappAllowlist: parseCsv(env.ALLOWLIST_WHATSAPP),
    ...(emailAddress ? { emailAddress } : {}),
    ...(emailAppPassword ? { emailAppPassword } : {}),
    emailImapHost: env.EMAIL_IMAP_HOST?.trim() || "imap.gmail.com",
    emailImapPort: parseNonNegativeInt(env.EMAIL_IMAP_PORT, 993),
    emailSmtpHost: env.EMAIL_SMTP_HOST?.trim() || "smtp.gmail.com",
    emailSmtpPort: parseNonNegativeInt(env.EMAIL_SMTP_PORT, 465),
    ...(emailSubjectPrefix ? { emailSubjectPrefix } : {}),
    emailPollIntervalMs: parseNonNegativeInt(env.EMAIL_POLL_INTERVAL_MS, 20_000),
    gmailAllowlist: parseCsv(env.ALLOWLIST_GMAIL ?? env.ALLOWLIST_EMAIL),
  };
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed) return fallback;
  if (trimmed === "true" || trimmed === "1" || trimmed === "yes") return true;
  if (trimmed === "false" || trimmed === "0" || trimmed === "no") return false;
  return fallback;
}

function parseCsv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}
