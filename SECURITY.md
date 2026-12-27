# Security Policy

`agy-harness` bridges remote messaging platforms to local AI coding agents capable of reading files and running shell commands. Security is **fail-closed** by default.

## Built-in Safeguards

- **Fail-closed allowlists (`EnvAllowlistPolicy`):** If `ALLOWLIST_*` (or `users.json`) has no entry for a channel, every remote sender is rejected before reaching `CommandRouter` or any agent CLI.
- **Per-user isolation (`users.json`):** Each `Principal` is confined to its own `workspaceDir` / `allowedWorkspaces`, `allowedModes` (guests cannot escalate to `/mode yolo`), optional isolated `agyHome`, per-user session namespace (`<id>:<channel>:<threadId>`), and `RATE_LIMIT_PER_MINUTE`.
- **Symlink-safe outbound attachments (`extractOutboundAttachments`):** `[[send_file:<path>]]` resolves `fs.realpathSync` and blocks `.env*`, `users.json`, `sessions.json`, and any file outside the user's allowed directories.
- **Email loop & spoofing protection (`EmailAdapter`):** Ignores self-sent and auto-generated emails (`Auto-Submitted`, `Precedence: bulk|list|junk`, `X-Auto-Response-Suppress`), strips quoted reply history, and checks `Authentication-Results` (`dkim=pass` or `spf=pass`) when present.
- **Secret redaction (`StructuredLogger`):** Redacts bot tokens before writing rotating logs (`data/logs/harness.log`).
- **No shell injection in subprocesses:** `agy` / `opencode` are spawned with `shell: false` for native binaries (only `.cmd`/`.bat` shims on Windows enable `shell: true` to avoid `EINVAL`).

## Hardening Recommendations for Hosts

1. Keep `AGY_DEFAULT_MODE=accept-edits` or `plan` for untrusted/guest tenants in `users.json`, and never grant `bypass` to untrusted senders.
2. Always use a **dedicated mailbox** for `EMAIL_ADDRESS` rather than your primary personal inbox.
3. Never commit `.env`, `users.json`, or `data/`.

## Reporting a Vulnerability

If you discover a security issue, **do not open a public issue with exploit details**. Use GitHub Private Vulnerability Reporting on the repository (`Security -> Advisories -> Report a vulnerability`) or contact the maintainer privately.
