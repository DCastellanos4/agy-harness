# Changelog

All notable changes to `agy-harness` are documented here.

## [0.1.0] - 2026-12-27

### Added
- **Hexagonal Core:** Channel-agnostic `HarnessService`, `CommandRouter`, `ThreadQueue`, `CronScheduler` (5-field local cron), and sandboxed `extractOutboundAttachments` (`[[send_file:<path>]]`).
- **Inbound Channels:**
  - `TelegramAdapter` (`grammy` long-polling, topics, attachments + 7-day cleanup, `setMyCommands`).
  - `DiscordAdapter` (`discord.js` Gateway, DMs/channels/threads, mention stripping, attachments).
  - `EmailAdapter` (`imapflow` IMAP IDLE + `nodemailer` SMTP, native Gmail `X-GM-THRID`, `In-Reply-To`/`References`, SPF/DKIM & loop protection).
  - `CliReplAdapter` for local interactive testing.
- **Agent Engines (`AgentPort`):**
  - `AntigravityCliAdapter` (`agy --print --output-format stream-json`, `denied_actions` reporting, stale-session auto-recovery).
  - `OpenCodeCliAdapter` (`opencode run --format json`) selectable via `AGENT_ENGINE=opencode`.
- **Operations & Security:**
  - Per-tenant `users.json` isolation (`workspaceDir`, `allowedWorkspaces`, `allowedModes`, `agyHome`) + per-user persistent `/mode`.
  - Rotating secret-redacted `StructuredLogger`, PID lock, `npm run setup` wizard, `npm run doctor`, cross-platform `daemon` installer (Windows/Linux/macOS), and Docker support (`Dockerfile` + `docker-compose.yml`).
  - GitHub Actions CI (`ubuntu-latest` + `windows-latest`, Node 24) and documentation portal (`docs/`).
