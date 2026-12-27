import fsSync from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { resolveProjectRoot } from "../bootstrap/config.js";

async function main(): Promise<void> {
  const projectRoot = resolveProjectRoot();
  const envPath = path.join(projectRoot, ".env");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  try {
    console.log("\n=== agy-harness interactive setup ===\n");

    if (fsSync.existsSync(envPath)) {
      const overwrite = await ask(rl, ".env already exists. Back it up to .env.bak and reconfigure? (y/N)", "n");
      if (!overwrite.toLowerCase().startsWith("y")) {
        console.log("Setup cancelled. Existing .env left untouched.");
        return;
      }
      fsSync.copyFileSync(envPath, `${envPath}.bak`);
      console.log(`Backed up existing .env -> ${envPath}.bak`);
    }

    const engineRaw = await ask(rl, "Agent engine [agy | opencode]", "agy");
    const agentEngine = engineRaw.toLowerCase() === "opencode" ? "opencode" : "agy";

    const workspaceInput = await ask(rl, "Default workspace path", projectRoot);
    const defaultWorkspace = path.resolve(projectRoot, workspaceInput);
    if (!fsSync.existsSync(defaultWorkspace)) {
      console.warn(`[WARN] Directory does not exist yet: ${defaultWorkspace}`);
    }

    const defaultMode = await ask(rl, "Default execution mode [bypass | accept-edits | plan | auto]", "bypass");

    // Telegram
    const telegramToken = await ask(rl, "Telegram BotFather token (leave blank to skip)", "");
    let telegramAllowlist = "";
    if (telegramToken) {
      telegramAllowlist = await ask(
        rl,
        "Your numeric Telegram user ID (leave blank to auto-detect by sending /start to the bot)",
        "",
      );
      if (!telegramAllowlist) {
        telegramAllowlist = await detectTelegramUserId(telegramToken);
      }
    }

    // Discord
    const discordToken = await ask(rl, "Discord bot token (leave blank to skip)", "");
    const discordAllowlist = discordToken
      ? await ask(rl, "Comma-separated allowed Discord user IDs", "")
      : "";

    // WhatsApp
    const waAnswer = await ask(rl, "Enable WhatsApp adapter via QR code? (y/N)", "n");
    const enableWhatsapp = waAnswer.toLowerCase().startsWith("y");
    const whatsappAllowlist = enableWhatsapp
      ? await ask(rl, "Comma-separated allowed phone numbers with country code (e.g. 34612345678)", "")
      : "";

    // Gmail / Email
    const emailAddress = await ask(rl, "Dedicated agent Gmail/email address (leave blank to skip)", "");
    const emailAppPassword = emailAddress
      ? await ask(rl, "Google App Password (16 characters)", "")
      : "";
    const gmailAllowlist = emailAddress
      ? await ask(rl, "Comma-separated authorized sender email addresses", "")
      : "";

    const lines = [
      `AGENT_ENGINE=${agentEngine}`,
      "AGY_PATH=",
      "OPENCODE_PATH=",
      `AGY_DEFAULT_MODE=${defaultMode}`,
      "AGY_MODEL=",
      "AGY_EFFORT=",
      "AGY_TIMEOUT_MS=300000",
      "",
      `DEFAULT_WORKSPACE=${defaultWorkspace}`,
      "SESSION_STORE_PATH=./data/sessions.json",
      "CRON_STORE_PATH=./data/crons.json",
      "USERS_CONFIG_PATH=",
      "RATE_LIMIT_PER_MINUTE=30",
      "",
      "LOG_LEVEL=info",
      "LOG_FILE=./data/logs/harness.log",
      "PID_FILE=./data/harness.pid",
      "ATTACHMENTS_DIR=./data/attachments",
      "DAEMON_MODE=false",
      "",
      "ENABLE_CLI_REPL=true",
      `TELEGRAM_BOT_TOKEN=${telegramToken}`,
      `ALLOWLIST_TELEGRAM=${telegramAllowlist}`,
      "",
      `DISCORD_BOT_TOKEN=${discordToken}`,
      `ALLOWLIST_DISCORD=${discordAllowlist}`,
      "",
      `ENABLE_WHATSAPP=${enableWhatsapp ? "true" : "false"}`,
      "WHATSAPP_AUTH_DIR=./data/whatsapp-auth",
      `ALLOWLIST_WHATSAPP=${whatsappAllowlist}`,
      "",
      `EMAIL_ADDRESS=${emailAddress}`,
      `EMAIL_APP_PASSWORD=${emailAppPassword}`,
      "EMAIL_IMAP_HOST=imap.gmail.com",
      "EMAIL_IMAP_PORT=993",
      "EMAIL_SMTP_HOST=smtp.gmail.com",
      "EMAIL_SMTP_PORT=465",
      "EMAIL_SUBJECT_PREFIX=",
      "EMAIL_POLL_INTERVAL_MS=20000",
      `ALLOWLIST_GMAIL=${gmailAllowlist}`,
      "",
    ];

    fsSync.writeFileSync(envPath, lines.join("\n"), "utf8");
    console.log(`\n[OK] Wrote ${envPath}`);
    console.log("Next steps:");
    console.log("  1. npm run doctor");
    console.log("  2. npm run dev   (or npm run daemon:install && npm run daemon:start)\n");
  } finally {
    rl.close();
  }
}

async function ask(
  rl: readline.Interface,
  prompt: string,
  fallback: string,
): Promise<string> {
  const suffix = fallback ? ` (${fallback})` : "";
  const answer = (await rl.question(`${prompt}${suffix}: `)).trim();
  return answer || fallback;
}

async function detectTelegramUserId(token: string): Promise<string> {
  try {
    const meRes = await fetch(`https://api.telegram.org/bot${token}/getMe`);
    const meJson = (await meRes.json()) as { ok?: boolean; result?: { username?: string } };
    if (!meJson.ok || !meJson.result?.username) {
      console.warn("[WARN] Could not verify Telegram token; leaving ALLOWLIST_TELEGRAM empty.");
      return "";
    }

    console.log(`Waiting up to 45s for you to send /start to @${meJson.result.username}...`);
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      const updRes = await fetch(`https://api.telegram.org/bot${token}/getUpdates?timeout=5`);
      const updJson = (await updRes.json()) as {
        ok?: boolean;
        result?: Array<{ message?: { from?: { id?: number; first_name?: string } } }>;
      };
      const sender = updJson.result?.find((u) => u.message?.from?.id)?.message?.from;
      if (sender?.id) {
        console.log(`[OK] Captured Telegram user ID ${sender.id} (${sender.first_name ?? "user"}).`);
        return String(sender.id);
      }
      await new Promise((r) => setTimeout(r, 1_500));
    }
    console.warn("[WARN] Timed out waiting for /start. Set ALLOWLIST_TELEGRAM manually in .env.");
    return "";
  } catch {
    console.warn("[WARN] Telegram auto-detection failed; set ALLOWLIST_TELEGRAM manually in .env.");
    return "";
  }
}

void main();
