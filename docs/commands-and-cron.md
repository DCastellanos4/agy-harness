# Slash Commands & Cron Scheduler

Every built-in command works identically across **Telegram**, **Discord**, **WhatsApp**, **Gmail**, and the **CLI REPL**. Unrecognized slash commands (such as Antigravity skills) are passed straight through to `agy`.

## Built-in Commands

| Command | Description |
|---|---|
| `/help` or `/start` | List all available harness commands and permitted modes for your user. |
| `/status` | Show `User`, `Agent`, `Thread`, `Conversation`, `Mode`, `Model`, and `Workspace`. |
| `/mode [mode]` | Inspect current mode or switch between `accept-edits`, `auto`, `plan`, `bypass` (alias: `yolo`). Saves both per-user default (`userModes`) and active thread mode. |
| `/model [id\|default]` | Inspect, override, or reset the model used for the current thread. |
| `/workspace [path\|default]` | Inspect or switch the working directory (symlink-safe, confined to your `allowedWorkspaces`). Starts a fresh `conversationId` because Antigravity sessions are workspace-bound. |
| `/new` or `/reset` | Start a fresh `conversationId` on the current thread while preserving your mode, workspace, and model. |
| `/session <id>` | Attach the current thread to one of your own existing Antigravity `conversationId`s (cross-user attach is blocked). |
| `/cron [list\|add <5-fields> <prompt>\|pause <id>\|resume <id>\|rm <id>]` | Manage recurring scheduled tasks bound to the current channel and thread. |
| `/logs [lines]` | Show the last N redacted lines (default `15`, max `50`) from `LOG_FILE` (requires `bypass` admin permission). |
| `/cancel` | Abort the active `agy` turn running in this thread. |

## Multi-Line Commands

Setup commands (`/mode`, `/model`, `/workspace`, `/new`, `/reset`, `/session`) can include a prompt on the lines below them:

```text
/mode plan
Review src/core/app/harness-service.ts for race conditions.
```

- If the command succeeds, the new mode/workspace/session is saved first and the remaining text runs immediately in that same turn, returning one combined reply.
- If the command fails validation or permission checks (for example, an unauthorized mode or workspace), the agent turn does **not** run and only the error reply is returned.

## Cron Scheduler (`/cron`)

`CronScheduler` (`src/core/app/cron-scheduler.ts`) evaluates standard 5-field cron expressions (`minute hour day-of-month month day-of-week`) against the host's local clock every 30 seconds and persists jobs atomically in `data/crons.json` (`CRON_STORE_PATH`).

- **Supported syntax:** `*`, `*/step`, exact values (`5`), ranges (`1-5`), comma lists (`1,15`), and Sunday as `0` or `7`.
- **Examples:**
  ```text
  /cron add 0 9 * * 1-5 Check open PRs and summarize CI failures
  /cron add */30 * * * * Verify docker containers are healthy
  /cron list
  /cron pause a1b2c3d4
  /cron resume a1b2c3d4
  /cron rm a1b2c3d4
  ```
- **Multi-line add:** `/cron add 0 9 * * *` on line 1 with the prompt on line 2 is also supported.
- **Isolation & routing:** Each job re-resolves the live owner `Principal` at execution time (skipping revoked users, clamping modes/workspaces, and forwarding `agyHome`), queues safely in `ThreadQueue`, resumes that thread's `conversationId`, and delivers output (including `[[send_file:...]]` attachments) back to the exact originating channel and thread.
