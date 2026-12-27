#!/usr/bin/env node
import { CliReplAdapter } from "./adapters/inbound/cli-repl-adapter.js";
import { DiscordAdapter } from "./adapters/inbound/discord/discord-adapter.js";
import { EmailAdapter } from "./adapters/inbound/email/email-adapter.js";
import { TelegramAdapter } from "./adapters/inbound/telegram/telegram-adapter.js";
import { WhatsAppAdapter } from "./adapters/inbound/whatsapp/whatsapp-adapter.js";
import { AntigravityCliAdapter } from "./adapters/outbound/antigravity/antigravity-cli-adapter.js";
import { OpenCodeCliAdapter } from "./adapters/outbound/opencode/opencode-cli-adapter.js";
import { EnvAllowlistPolicy } from "./adapters/outbound/auth/env-allowlist-policy.js";
import { acquirePidLock } from "./adapters/outbound/logging/pid-lock.js";
import { StructuredLogger } from "./adapters/outbound/logging/structured-logger.js";
import { JsonSessionStore } from "./adapters/outbound/storage/json-session-store.js";
import { loadConfig, loadDotEnvFile } from "./bootstrap/config.js";
import { HarnessService } from "./core/app/harness-service.js";
import type { ChannelPort } from "./core/ports/channel-port.js";

async function main(): Promise<void> {
  loadDotEnvFile();
  const config = loadConfig();

  const logger = new StructuredLogger({
    level: config.logLevel,
    logFilePath: config.logFilePath,
    writeToConsole: !config.daemonMode,
  });

  const releasePidLock = acquirePidLock(config.pidFilePath);

  const channels: ChannelPort[] = [];
  if (config.enableCliRepl && process.stdin.isTTY) {
    channels.push(new CliReplAdapter());
  }
  if (config.telegramBotToken) {
    channels.push(
      new TelegramAdapter({
        token: config.telegramBotToken,
        attachmentsDir: config.attachmentsDir,
        logger,
      }),
    );
  }
  if (config.discordBotToken) {
    channels.push(
      new DiscordAdapter({
        token: config.discordBotToken,
        attachmentsDir: config.attachmentsDir,
        logger,
      }),
    );
  }
  if (config.enableWhatsapp) {
    channels.push(
      new WhatsAppAdapter({
        authDir: config.whatsappAuthDir,
        attachmentsDir: config.attachmentsDir,
        logger,
      }),
    );
  }
  if (config.emailAddress && config.emailAppPassword) {
    channels.push(
      new EmailAdapter({
        address: config.emailAddress,
        appPassword: config.emailAppPassword,
        imapHost: config.emailImapHost,
        imapPort: config.emailImapPort,
        smtpHost: config.emailSmtpHost,
        smtpPort: config.emailSmtpPort,
        subjectPrefix: config.emailSubjectPrefix,
        pollIntervalMs: config.emailPollIntervalMs,
        attachmentsDir: config.attachmentsDir,
        logger,
      }),
    );
  }

  if (channels.length === 0) {
    releasePidLock();
    throw new Error(
      "No channels enabled. Provide TELEGRAM_BOT_TOKEN, DISCORD_BOT_TOKEN, ENABLE_WHATSAPP=true, or EMAIL_ADDRESS/EMAIL_APP_PASSWORD, or run interactively with ENABLE_CLI_REPL=true.",
    );
  }

  const agent =
    config.agentEngine === "opencode"
      ? new OpenCodeCliAdapter({
          opencodePath: config.opencodePath,
          timeoutMs: config.timeoutMs,
          logger,
        })
      : new AntigravityCliAdapter({
          agyPath: config.agyPath,
          timeoutMs: config.timeoutMs,
          logger,
        });
  const sessionStore = new JsonSessionStore(config.sessionStorePath);
  const authPolicy = new EnvAllowlistPolicy({
    usersFilePath: config.usersConfigPath,
    fallbackOwnerWorkspaceDir: config.defaultWorkspaceDir,
    fallbackOwnerDefaultMode: config.defaultExecutionMode,
    telegramAllowedIds: config.telegramAllowlist,
    discordAllowedIds: config.discordAllowlist,
    whatsappAllowedIds: config.whatsappAllowlist,
    gmailAllowedAddresses: config.gmailAllowlist,
  });

  const harness = new HarnessService({
    channels,
    agent,
    sessionStore,
    authPolicy,
    defaultExecutionMode: config.defaultExecutionMode,
    defaultModel: config.defaultModel,
    defaultEffort: config.defaultEffort,
    attachmentsDir: config.attachmentsDir,
    logFilePath: config.logFilePath,
    cronStorePath: config.cronStorePath,
    maxRequestsPerMinute: config.maxRequestsPerMinute,
    logger,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("Shutting down harness", { signal });
    try {
      await harness.stop();
    } finally {
      releasePidLock();
    }
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("uncaughtException", (err) => {
    logger.error("Uncaught exception", { error: err.stack ?? err.message });
    releasePidLock();
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    logger.error("Unhandled rejection", {
      error: reason instanceof Error ? (reason.stack ?? reason.message) : String(reason),
    });
  });

  logger.info("Starting harness", {
    daemonMode: config.daemonMode,
    logLevel: config.logLevel,
    logFilePath: config.logFilePath,
    channels: channels.map((c) => c.id),
    usersConfigPath: config.usersConfigPath ?? "(env single-owner)",
  });

  await harness.start();
}

main().catch((err) => {
  console.error("[harness] Fatal startup error:", err);
  process.exit(1);
});
