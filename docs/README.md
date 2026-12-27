# agy-harness Documentation

Technical documentation for **agy-harness**, written directly against the TypeScript source code.

## Guides

- [Connecting Services](connecting-services.md) — Step-by-step setup for **Telegram**, **Discord**, **WhatsApp**, **Gmail (IMAP/SMTP)**, and multi-user isolation (`users.json`).
- [Architecture](architecture.md) — Hexagonal ports & adapters, message lifecycle, thread keys, and session persistence.
- [Commands & Cron](commands-and-cron.md) — All 10 slash commands (including `/logs` and `/cron pause|resume`), multi-line command chaining, and the 5-field `/cron` scheduler.
- [Security](security.md) — Fail-closed allowlists, SPF/DKIM & loop guards, workspace confinement, and log secret redaction.
- [Contributing](../CONTRIBUTING.md) — Local workflow and how to add a new `ChannelPort` or `AgentPort` in 15 minutes.
- [Security Policy](../SECURITY.md) — Threat model, hardening tips, and vulnerability reporting.
- [Changelog](../CHANGELOG.md) — Release history.

## Conventions

- All secrets (`TELEGRAM_BOT_TOKEN`, `DISCORD_BOT_TOKEN`, `EMAIL_APP_PASSWORD`) live exclusively in `.env` (gitignored).
- Runtime state (`data/sessions.json`, `data/crons.json`, `data/logs/`, `data/attachments/`, `data/harness.pid`) and `users.json` are gitignored and never committed.
