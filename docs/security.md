# Security & Isolation Model

Remote access to a coding agent carries host execution risk. `agy-harness-tbd` enforces explicit defense-in-depth boundaries at the harness layer:

1. **Fail-closed sender authorization (`EnvAllowlistPolicy`):**
   - If `users.json` is absent and all `ALLOWLIST_*` variables are empty, every remote message on Telegram, Discord, and Gmail is rejected before reaching `CommandRouter` or `agy`.
   - When `users.json` is present, `.env` single-owner allowlists are ignored so access rules have one unambiguous source of truth.
2. **Per-user sandboxing (`Principal`):**
   - Each user entry binds a fixed `workspaceDir`, `allowedWorkspaces`, `allowedModes`, and optional `agyHome`.
   - `/workspace` validates target paths against `allowedWorkspaces` using `path.relative` boundary checks.
   - `/session <id>` refuses attaching to any `conversationId` owned by another `ownerId` in `data/sessions.json`.
   - `/cron rm <id>` only allows deleting jobs owned by the caller's `ownerId`.
3. **Email spoofing & loop prevention (`email-adapter.ts` / `email-utils.ts`):**
   - Ignores self-authored messages (`sender === EMAIL_ADDRESS`) and tracks sent/seen `Message-ID`s.
   - Drops auto-generated/bulk/out-of-office messages (`Auto-Submitted`, `Precedence: bulk|list|junk|auto_reply`, `X-Auto-Response-Suppress`).
   - Rejects inbound mail with failing `Authentication-Results` (`dkim=pass` or `spf=pass` required when header is present).
   - Marks messages `\Seen` immediately before dispatching slow agent turns to prevent duplicate execution on poll ticks.
4. **Outbound attachment confinement (`outbound-attachments.ts`):**
   - Resolves symlinks via `fs.realpathSync` and rejects any `[[send_file:<path>]]` outside the user's `workspaceDir`, `allowedWorkspaces`, and `ATTACHMENTS_DIR`.
   - Explicitly blocks sensitive basenames (`.env`, `.env.*`, `users.json`, `sessions.json`).
5. **Log redaction & repository hygiene (`structured-logger.ts`, `.gitignore`):**
   - `StructuredLogger` rotates logs (`5 MB`, `3` backups) and automatically redacts Telegram and Discord bot tokens before writing to console or disk.
   - `.gitignore` excludes `data/`, `workspaces/`, `.env`, `.env.*` (except `.env.example`), `users.json`, and `*.log` so logs and runtime credentials never enter Git.
6. **Single-instance locking & rate limiting:**
   - `data/harness.pid` prevents duplicate daemon instances polling the same bots/mailbox.
   - Per-principal sliding-window rate limit (`RATE_LIMIT_PER_MINUTE`, default `30`) throttles bursts.
