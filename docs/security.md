# Security & Isolation Model

Remote access to a coding agent carries host execution risk. `agy-harness` enforces explicit defense-in-depth boundaries at the harness layer:

1. **Fail-closed sender authorization & hot-reload (`EnvAllowlistPolicy`):**
   - If `users.json` is absent and all `ALLOWLIST_*` variables are empty, every remote message on Telegram, Discord, WhatsApp, and Gmail is rejected before touching `CommandRouter`, media downloads, or `agy`.
   - When `users.json` is present, `.env` single-owner allowlists are ignored so access rules have one unambiguous source of truth, and edits to `users.json` hot-reload automatically based on file mtime without restarting the daemon.
2. **Per-user & per-thread sandboxing (`Principal`):**
   - Each user entry binds a fixed `workspaceDir`, `allowedWorkspaces`, `allowedModes`, and optional `agyHome`.
   - `/workspace` and outbound `[[send_file:<path>]]` share `path-sandbox.ts` (`fs.realpathSync` symlink resolution) so directory junctions/symlinks escaping `allowedWorkspaces` are rejected.
   - Inbound attachments download lazily **only after authorization and rate-limit checks pass** (capped at `20 MB`), and outbound access to `ATTACHMENTS_DIR` is scoped strictly to the caller's `<channel>-<threadId>` subfolder.
   - `/session <id>` refuses attaching to any `conversationId` owned by another `ownerId` in `data/sessions.json`.
   - Scheduled `/cron` executions re-resolve the live `Principal` at trigger time (skipping revoked users, clamping modes/workspaces, and forwarding `agyHome`), and `/cron pause|resume|rm` enforce caller ownership.
   - `/logs [lines]` requires `bypass` admin permission.
3. **Email spoofing & loop prevention (`email-adapter.ts` / `email-utils.ts`):**
   - Ignores self-authored messages (`sender === EMAIL_ADDRESS`) and tracks sent/seen `Message-ID`s.
   - Drops auto-generated/bulk/out-of-office messages (`Auto-Submitted`, `Precedence: bulk|list|junk|auto_reply`, `X-Auto-Response-Suppress`).
   - Rejects inbound mail with failing `Authentication-Results` (`dkim=pass` or `spf=pass` required when header is present).
   - Marks messages `\Seen` immediately before dispatching slow agent turns to prevent duplicate execution on poll ticks.
4. **Log redaction & repository hygiene (`structured-logger.ts`, `.gitignore`):**
   - `StructuredLogger` rotates logs (`5 MB`, `3` backups) and automatically redacts Telegram tokens, Discord tokens, and HTTP `Bearer`/`Basic` tokens before writing to console or disk.
   - `.gitignore` excludes `data/`, `workspaces/`, `.env`, `.env.*` (except `.env.example`), `users.json`, and `*.log` so logs and runtime credentials never enter Git.
6. **Single-instance locking & rate limiting:**
   - `data/harness.pid` prevents duplicate daemon instances polling the same bots/mailbox.
   - Per-principal sliding-window rate limit (`RATE_LIMIT_PER_MINUTE`, default `30`) throttles bursts.
