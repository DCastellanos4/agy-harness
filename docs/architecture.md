# Hexagonal Architecture

`agy-harness` follows **Ports & Adapters** so the core orchestration logic stays completely independent of chat SDKs, email protocols, filesystem formats, and CLI flags.

## Layer Map

| Layer | Directory | Responsibility |
|---|---|---|
| **Domain** | `src/core/domain/` | Value objects and typed errors (`IncomingMessage`, `OutgoingMessage`, `ReplyTarget`, `Principal`, `SessionRecord`, `ExecutionMode`). |
| **Ports** | `src/core/ports/` | Pure interfaces (`ChannelPort`, `AgentPort`, `AuthPolicyPort`, `SessionStorePort`, `LoggerPort`). |
| **Application Core** | `src/core/app/` | `HarnessService`, `CommandRouter`, `CronScheduler`, `ThreadQueue`, `path-sandbox.ts`, `extractOutboundAttachments`. |
| **Driving Adapters (Inbound)** | `src/adapters/inbound/` | `TelegramAdapter`, `DiscordAdapter`, `WhatsAppAdapter`, `EmailAdapter`, `CliReplAdapter`, plus shared `attachments.ts` and `chunking.ts`. |
| **Driven Adapters (Outbound)** | `src/adapters/outbound/` | `AntigravityCliAdapter`, `OpenCodeCliAdapter`, `EnvAllowlistPolicy`, `JsonSessionStore`, `StructuredLogger`, `pid-lock.ts`, `cli-process.ts`. |
| **Composition Root & CLI** | `src/bootstrap/`, `src/main.ts`, `src/cli/` | `.env` loader, typed config validation, `doctor` diagnostics, and cross-platform `daemon` manager. |

## Request Lifecycle

1. **Inbound normalization:** A channel adapter receives a message, downloads any attachments into `ATTACHMENTS_DIR/<channel>-<threadId>/`, strips noise (bot mentions or email quote history), and emits an `IncomingMessage`.
2. **Authorization (fail-closed):** `EnvAllowlistPolicy.authorize(message)` maps `(channel, senderId)` to a `Principal` or returns `null` (logged as `Rejected unauthorized sender`, no reply sent).
3. **Rate limiting & per-thread serialization:** `HarnessService` enforces `RATE_LIMIT_PER_MINUTE` per principal and enqueues work in `ThreadQueue` keyed by `<principalId>:<channel>:<threadId>` so concurrent messages in the same thread never race.
4. **Slash command routing:** `handleHarnessCommand()` parses the first line. Read-only queries (`/help`, `/status`) and errors reply immediately; setup commands (`/mode`, `/model`, `/workspace`, `/new`, `/session`) update state and, when followed by additional lines, pass the trailing prompt straight into the agent turn.
5. **Agent execution (`agy` or `opencode`):** `AntigravityCliAdapter` spawns `agy --print <prompt> --output-format stream-json` with `--dangerously-skip-permissions` (for `bypass`) or `--mode <mode>`, plus `--conversation <id>` when resuming an existing thread (or `OpenCodeCliAdapter` spawns `opencode run --format json --session <id>` when `AGENT_ENGINE=opencode`). If the engine reports an unrecoverable session error, `HarnessService.runWithRecovery()` automatically retries once with a fresh session.
6. **Outbound delivery:** `extractOutboundAttachments()` validates any `[[send_file:<path>]]` directives against the user's `allowedWorkspaces` + `ATTACHMENTS_DIR`, and `channel.sendMessage()` replies strictly to the originating `ReplyTarget`.
