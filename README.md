# agy-harness-tbd

Lightweight, self-hosted AI agent harness built with **Hexagonal Architecture (Ports & Adapters)** in TypeScript (Node 24+), using **Google Antigravity (`agy` CLI)** as the primary agent engine.

Write to your agent from a channel (Telegram, CLI REPL, and upcoming Discord / WhatsApp / Gmail adapters) and receive replies on that **exact same channel and thread**, with per-user isolation, persistent conversation continuity, rotating debug logs, and background daemon auto-start.

## Quick Start

1. Install dependencies and copy `.env.example`:
   ```bash
   npm install
   cp .env.example .env
   ```
2. Configure `.env`:
   - Set `DEFAULT_WORKSPACE` to your target folder/repo.
   - Set `TELEGRAM_BOT_TOKEN` (from `@BotFather`) and `ALLOWLIST_TELEGRAM` (your numeric Telegram user ID).
3. Run diagnostics:
   ```bash
   npm run doctor
   ```
4. Start interactively or install as a boot daemon:
   ```bash
   npm run dev            # interactive foreground
   npm run daemon:install # build + register auto-start daemon (Windows/Linux/macOS)
   npm run daemon:start   # start daemon in background
   npm run daemon:status  # check PID + startup registration
   npm run daemon:logs    # tail rotating daemon logs
   npm run daemon:stop    # stop background daemon
   ```

## Multi-User Isolation & Security

- **Fail-closed by default:** Remote channels reject every sender unless explicitly listed in `ALLOWLIST_*` (single-owner `.env`) or `users.json` (see `users.example.json`).
- **Per-user sandboxing (`users.json`):** Each authorized user gets an isolated `Principal` with their own `workspaceDir`, `allowedModes` (e.g., restrict guests to `["plan", "accept-edits"]` without `bypass`), optional `agyHome` (separate `~/.gemini` Antigravity auth/agents), and isolated session namespace (`<userId>:<channel>:<threadId>`).
- **Rate limiting & PID lock:** Enforces per-user requests/minute limits (`RATE_LIMIT_PER_MINUTE`) and prevents duplicate polling instances via `data/harness.pid`.

## Harness Slash Commands (available in every channel)

- `/help` — Show available commands
- `/status` — Show user, thread, `conversationId`, active mode, and workspace
- `/mode [accept-edits|auto|plan|bypass|yolo]` — Inspect or switch execution mode (`bypass` / `yolo` passes `--dangerously-skip-permissions`, subject to your user's `allowedModes`)
- `/new` (or `/reset`) — Start a fresh Antigravity conversation while preserving your mode
- `/session <id>` — Attach the current channel thread to one of your own existing Antigravity `conversationId`s
- `/cancel` — Abort the currently running agent turn for this thread
