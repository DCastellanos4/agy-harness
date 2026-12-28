<p align="center">
  <strong>AGY HARNESS</strong>
</p>

<p align="center"><em>Your Antigravity CLI, from any chat.</em></p>

<p align="center">
  <a href="https://github.com/DCastellanos4/agy-harness/actions/workflows/ci.yml"><img src="https://github.com/DCastellanos4/agy-harness/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-24%2B-green.svg" alt="Node.js 24+"></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-ESM-3178C6.svg" alt="TypeScript ESM"></a>
  <a href="tests/"><img src="https://img.shields.io/badge/Tests-65%20automated-brightgreen.svg" alt="65 automated tests"></a>
</p>

**agy-harness** is a self-hosted, bidirectional AI agent harness built with **Hexagonal Architecture (Ports & Adapters)** in TypeScript (Node 24+), using **Google Antigravity (`agy`)** or **OpenCode (`opencode`)** as its local execution engine.

Message your local Antigravity workspace from **Telegram**, **Discord**, **WhatsApp**, **Gmail (IMAP/SMTP)**, or the **CLI REPL**, and receive replies strictly in the **exact originating channel and thread**—with persistent `conversationId` continuity, per-user sandboxing, multi-line slash commands, built-in `/cron` scheduling, rotating redacted logs, and cross-platform background daemon auto-start.

**Documentation:** service connection guides (Telegram, Discord, WhatsApp, Gmail, `users.json`), architecture, security model, and command reference live on the [project documentation site](https://dcastellanos4.github.io/agy-harness/) and in [docs/](docs/README.md).

---

## Demo

<table>
  <tr>
    <td width="62%" align="center">
      <img src="docs/assets/demo.gif" alt="agy-harness multi-channel CLI, slash commands, and cron walkthrough" width="100%">
      <br><sub>Multi-channel commands, per-user modes, <code>/cron</code>, and <code>[[send_file:...]]</code> replies</sub>
    </td>
    <td width="38%" align="center">
      <img src="docs/assets/demo-telegram.jpg" alt="Real Telegram bot session running /start and /new" width="100%">
      <br><sub>Live Telegram capture: <code>/start</code>, <code>/new</code>, and agent turn</sub>
    </td>
  </tr>
</table>

---

## Architecture

Hexagonal (ports & adapters): the core application service never depends on vendor SDKs or transport details. Inbound adapters normalize messages into one `IncomingMessage` contract; outbound ports reach the `agy` CLI, session/cron persistence, authorization policy, and structured logging through swappable adapters.

```mermaid
flowchart LR
    subgraph Inbound["Inbound Driving Adapters"]
        TG["Telegram (grammy long-polling)"]
        DC["Discord (discord.js Gateway)"]
        WA["WhatsApp (Baileys Web)"]
        GM["Gmail / Email (IMAP IDLE + SMTP)"]
        CLI["CLI REPL (local stdin/stdout)"]
    end

    subgraph Core["Hexagonal Core (src/core)"]
        HS["HarnessService<br/>(ThreadQueue + RateLimiter + Turn Recovery)"]
        CR["CommandRouter<br/>(/mode, /workspace, /cron, /logs)"]
        CS["CronScheduler<br/>(5-field local cron -> data/crons.json)"]
    end

    subgraph Outbound["Outbound Driven Adapters"]
        AGY["AntigravityCliAdapter<br/>(agy --print --output-format stream-json)"]
        OC["OpenCodeCliAdapter<br/>(opencode run --format json)"]
        AUTH["EnvAllowlistPolicy<br/>(fail-closed hot-reload users.json / .env)"]
        STORE["JsonSessionStore<br/>(atomic data/sessions.json)"]
        LOG["StructuredLogger<br/>(rotating, token-redacted)"]
    end

    TG --> HS
    DC --> HS
    WA --> HS
    GM --> HS
    CLI --> HS
    HS --> CR
    HS --> CS
    HS --> AUTH
    HS --> STORE
    HS --> AGY
    HS --> OC
    HS --> LOG
```

## Why agy-harness?

- **Small & auditable:** Strict hexagonal core (`src/core/`) with zero vendor SDK dependencies—easy to audit before giving an AI shell/file access to your machine.
- **Swappable agent engine (`AgentPort`):** Run **Antigravity (`agy`)** or **OpenCode (`opencode`)** behind the same port (`AGENT_ENGINE=agy|opencode` or `--agent=opencode`).
- **Real multi-tenant isolation:** Separate family/team users in `users.json` with isolated workspaces, allowed execution modes, and optional `agyHome` profiles.
- **Zero open ports:** All channels connect outbound (polling, Gateway WebSocket, IMAP IDLE + SMTP) with built-in `/cron` scheduling.

---

## What it does

- **Four remote channels + local REPL:** Telegram (`grammy` polling), Discord (`discord.js` Gateway for DMs, server channels, and threads), WhatsApp (`@whiskeysockets/baileys` linked device with terminal QR pairing), and Gmail (`imapflow` + `nodemailer` with native Gmail thread IDs `gm-<threadId>` and `In-Reply-To`/`References` headers)—all outbound connections requiring zero open ports or public webhooks.
- **Persistent conversation continuity:** Each `(principalId, channel, threadId)` maps to its own Antigravity `conversationId` in `data/sessions.json`. Replying to a Telegram topic, Discord thread, WhatsApp chat, or Gmail email resumes that exact `agy` session via `--conversation <id>` (with automatic fresh-session recovery if a stale ID cannot resume).
- **Per-user isolation & hot-reload (`users.json`):** Fail-closed authorization maps each sender to an isolated `Principal` with their own `workspaceDir`, `allowedWorkspaces`, `allowedModes`, optional `agyHome`, and rate limit (`RATE_LIMIT_PER_MINUTE`), hot-reloading edits automatically.
- **Execution modes (`bypass` default, customizable per user):** Defaults to `bypass` (`--dangerously-skip-permissions`) for unattended headless execution while letting any authorized user switch to `plan`, `accept-edits`, `auto`, or `bypass` (`yolo`) per user and thread.
- **Multi-line slash commands & admin `/logs`:** Combine setup commands with a prompt in one message (e.g. `/new\nAudit the latest logs` or `/mode plan\nReview this module`), or inspect recent redacted logs via `/logs` (`bypass` admin only).
- **Built-in `/cron` scheduler:** Schedule, pause, resume, list, and delete recurring 5-field cron tasks directly from any chat (`/cron add 0 9 * * * Summarize my inbox`) with live permission verification and results delivered back to the originating thread.
- **Bidirectional attachments & guardrails:** Downloads inbound images/documents lazily after authorization (capped at `20 MB`) into `data/attachments/<channel>-<threadId>/` and attaches outbound `[[send_file:<path>]]` artifacts only from the user's allowed workspace roots or that thread's own attachment folder (symlink-safe, blocking `.env`, `users.json`, and `sessions.json`).

---

## Documentation

- [Documentation Portal (GitHub Pages)](https://dcastellanos4.github.io/agy-harness/)
- [Documentation Index](docs/README.md)
- [Connecting Services (Telegram, Discord, WhatsApp, Gmail, Multi-User)](docs/connecting-services.md)
- [Hexagonal Architecture](docs/architecture.md)
- [Slash Commands & Cron Scheduler](docs/commands-and-cron.md)
- [Security & Isolation Model](docs/security.md)

---

## CI/CD

GitHub Actions (`.github/workflows/ci.yml`) runs on both `ubuntu-latest` and `windows-latest` for every push and pull request to `main`/`master`, verifying:
1. `npm run typecheck` (`tsc --noEmit`)
2. `npm run build` (`tsc`)
3. `npm test` (`vitest run` across 16 test suites / 65 automated tests)

---

## Quickstart

### 1. Requirements
- **Node.js v24.0.0+** (`engines.node >= 24.0.0`)
- **Google Antigravity CLI (`agy`)** installed and authenticated on the host (`~/.gemini/bin/agy` or on `PATH`)

### 2. Installation
```bash
git clone https://github.com/DCastellanos4/agy-harness.git
cd agy-harness
npm install
```

### 3. Configuration (Interactive Wizard or Manual `.env`)
Run the interactive setup wizard (includes automatic Telegram user ID detection):
```bash
npm run setup
```

Or copy `.env.example` manually (never commit `.env` or `users.json`):
```bash
cp .env.example .env
```

Configure the engine and channels you want to enable in `.env` (see [docs/connecting-services.md](docs/connecting-services.md) for step-by-step setup):
```ini
# Agent engine: agy | opencode
AGENT_ENGINE=agy
# Default mode (bypass = --dangerously-skip-permissions; users can switch via /mode)
AGY_DEFAULT_MODE=bypass
DEFAULT_WORKSPACE=/path/to/your/workspace

# Telegram (optional)
TELEGRAM_BOT_TOKEN=
ALLOWLIST_TELEGRAM=

# Discord (optional — enable Message Content Intent in Developer Portal)
DISCORD_BOT_TOKEN=
ALLOWLIST_DISCORD=

# WhatsApp (optional — run npm run start interactively once to scan QR)
ENABLE_WHATSAPP=false
ALLOWLIST_WHATSAPP=

# Gmail / Email (optional — requires Google App Password)
EMAIL_ADDRESS=
EMAIL_APP_PASSWORD=
ALLOWLIST_GMAIL=
```

For multi-user sandboxing (separate workspaces, allowed modes, or `agyHome`), copy `users.example.json` to `users.json`.

### 4. Diagnostics & Tests
```bash
npm run doctor
npm test
```

### 5. Running Interactively or as a Boot Daemon
```bash
npm run dev            # interactive foreground (tsx watch)
npm run daemon:install # build + register auto-start daemon (Windows/Linux/macOS)
npm run daemon:start   # start background daemon
npm run daemon:status  # inspect PID + startup registration
npm run daemon:logs    # tail rotating daemon logs
npm run daemon:stop    # stop background daemon
```

### 6. Docker (Optional)
```bash
docker compose up -d --build
```

---

## Contributing, Security & Changelog

- [Contributing Guide](CONTRIBUTING.md) — Add a new `ChannelPort` or `AgentPort` adapter in 15 minutes
- [Code of Conduct](CODE_OF_CONDUCT.md) — Community standards
- [Security Policy](SECURITY.md) — Fail-closed auth, workspace sandboxing, and vulnerability reporting
- [Changelog](CHANGELOG.md) — Release notes

## License

MIT License. See [LICENSE](LICENSE) for details.
