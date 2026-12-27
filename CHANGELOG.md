# Changelog

All notable changes to `agy-harness` are documented here.

## [0.1.0] - 2026-12-27

### Added
- **Hexagonal Core:** Channel-agnostic `HarnessService`, `CommandRouter`, `CronScheduler` (5-field local cron with `pause`/`resume`), symlink-safe `path-sandbox.ts`, and sandboxed `extractOutboundAttachments` (`[[send_file:<path>]]`).
- **Inbound Channels:**
  - `TelegramAdapter` (`grammy` long-polling, topics, lazy attachments + 7-day cleanup, `setMyCommands`).
  - `DiscordAdapter` (`discord.js` Gateway, DMs/channels/threads, mention stripping, lazy attachments).
  - `WhatsAppAdapter` (`@whiskeysockets/baileys` Web companion with terminal QR pairing, E.164/JID normalization, lazy attachments, chunked replies).
  - `EmailAdapter` (`imapflow` IMAP IDLE + `nodemailer` SMTP, native Gmail `X-GM-THRID`, `In-Reply-To`/`References`, SPF/DKIM & loop protection).
  - `CliReplAdapter` for local interactive testing.
- **Agent Engines (`AgentPort`):**
  - `AntigravityCliAdapter` (`agy --print --output-format stream-json`, `denied_actions` reporting, stale-session auto-recovery).
  - `OpenCodeCliAdapter` (`opencode run --format json`) selectable via `AGENT_ENGINE=opencode`.
- **Operations & Security:**
  - Per-tenant `users.json` isolation (`workspaceDir`, `allowedWorkspaces`, `allowedModes`, `agyHome`) with mtime hot-reload, live cron principal checks, lazy post-auth attachment downloads, and per-user persistent `/mode`.
  - Admin-only `/logs [lines]` command, rotating secret-redacted `StructuredLogger` (`Telegram`, `Discord`, `Bearer`/`Basic` tokens), PID lock, `npm run setup` wizard, `npm run doctor`, cross-platform `daemon` installer (Windows/Linux/macOS), and Docker support (`Dockerfile` + `docker-compose.yml`).
  - GitHub Actions CI (`ubuntu-latest` + `windows-latest`, Node 24) and documentation portal (`docs/`).
