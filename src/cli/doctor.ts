import fsSync from "node:fs";
import { AntigravityCliAdapter } from "../adapters/outbound/antigravity/antigravity-cli-adapter.js";
import { OpenCodeCliAdapter } from "../adapters/outbound/opencode/opencode-cli-adapter.js";
import { isProcessAlive, readPidFile } from "../adapters/outbound/logging/pid-lock.js";
import { loadConfig, loadDotEnvFile } from "../bootstrap/config.js";

async function main(): Promise<void> {
  loadDotEnvFile();
  const config = loadConfig();

  let hasErrors = false;
  const pass = (label: string, detail: string) => console.log(`[OK]   ${label}: ${detail}`);
  const warn = (label: string, detail: string) => console.warn(`[WARN] ${label}: ${detail}`);
  const fail = (label: string, detail: string) => {
    hasErrors = true;
    console.error(`[FAIL] ${label}: ${detail}`);
  };

  const major = Number(process.versions.node.split(".")[0]);
  if (major >= 24) {
    pass("Node.js", `v${process.versions.node}`);
  } else {
    fail("Node.js", `v${process.versions.node} detected; Node >=24.0.0 is recommended.`);
  }

  const agent =
    config.agentEngine === "opencode"
      ? new OpenCodeCliAdapter({ opencodePath: config.opencodePath })
      : new AntigravityCliAdapter({ agyPath: config.agyPath });
  const health = await agent.healthCheck();
  if (health.ok) {
    pass(`Agent CLI (${config.agentEngine})`, health.detail);
  } else {
    fail(`Agent CLI (${config.agentEngine})`, health.detail);
  }

  if (fsSync.existsSync(config.defaultWorkspaceDir)) {
    pass("Workspace", config.defaultWorkspaceDir);
  } else {
    fail("Workspace", `Directory does not exist: ${config.defaultWorkspaceDir}`);
  }

  pass("Default Mode", config.defaultExecutionMode);
  pass("Logging", `${config.logLevel} -> ${config.logFilePath}`);

  if (config.usersConfigPath) {
    pass("Auth Policy", `multi-user config (${config.usersConfigPath})`);
  } else if (
    config.telegramAllowlist.length > 0 ||
    config.discordAllowlist.length > 0 ||
    config.whatsappAllowlist.length > 0 ||
    config.gmailAllowlist.length > 0
  ) {
    pass(
      "Auth Policy",
      `env single-owner (${config.telegramAllowlist.length} Telegram IDs, ${config.discordAllowlist.length} Discord IDs, ${config.whatsappAllowlist.length} WhatsApp IDs, ${config.gmailAllowlist.length} Email addresses)`,
    );
  } else {
    warn("Auth Policy", "no remote users authorized (fail-closed)");
  }

  if (config.telegramBotToken) {
    pass("Telegram", "bot token configured");
  } else {
    warn("Telegram", "not configured (TELEGRAM_BOT_TOKEN empty)");
  }

  if (config.discordBotToken) {
    pass("Discord", "bot token configured");
  } else {
    warn("Discord", "not configured (DISCORD_BOT_TOKEN empty)");
  }

  if (config.enableWhatsapp) {
    pass("WhatsApp", `enabled (authDir: ${config.whatsappAuthDir})`);
  } else {
    warn("WhatsApp", "not enabled (ENABLE_WHATSAPP=false)");
  }

  if (config.emailAddress && config.emailAppPassword) {
    pass("Email/Gmail", `${config.emailAddress} (${config.emailImapHost}:${config.emailImapPort})`);
  } else if (config.emailAddress || config.emailAppPassword) {
    warn("Email/Gmail", "partially configured (both EMAIL_ADDRESS and EMAIL_APP_PASSWORD required)");
  } else {
    warn("Email/Gmail", "not configured (EMAIL_ADDRESS empty)");
  }

  const pid = readPidFile(config.pidFilePath);
  if (pid && isProcessAlive(pid)) {
    pass("Daemon", `running (PID ${pid})`);
  } else {
    warn("Daemon", "not currently running");
  }

  process.exitCode = hasErrors ? 1 : 0;
}

void main();
