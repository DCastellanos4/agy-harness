# Contributing to agy-harness

Contributions are welcome—especially new **channel adapters** (`ChannelPort`), **agent engines** (`AgentPort`), bug fixes, and documentation improvements.

## Local Development

```bash
npm install
npm run typecheck
npm run build
npm test
```

All PRs must pass `npm run typecheck`, `npm run build`, and `npm test` (verified automatically on Ubuntu and Windows in `.github/workflows/ci.yml`).

---

## Adding a New Channel Adapter (`ChannelPort`) in 15 Minutes

Because the core (`src/core/`) is completely decoupled from messaging SDKs, adding a new platform (Slack, WhatsApp, Matrix, etc.) requires touching only 4 places:

1. **Create your adapter** under `src/adapters/inbound/<platform>/<platform>-adapter.ts` implementing [ChannelPort](src/core/ports/channel-port.ts):
   - `readonly id = "<platform>"`
   - `start(onMessage)`: connect to your platform and call `onMessage(IncomingMessage)` with `{ id, target: { channel, threadId, replyToMessageId, metadata }, senderId, text, receivedAt }`.
   - `stop()`: clean disconnect on `SIGINT`/`SIGTERM`.
   - `sendMessage(target, message)`: deliver `message.text` (use `chunkText` from `src/adapters/inbound/shared/chunking.ts`) and any `message.attachments` strictly to `target.threadId`.
2. **Add config fields** in `src/bootstrap/config.ts` and `.env.example` (token + `ALLOWLIST_<PLATFORM>`).
3. **Wire it in `src/main.ts`** and `src/adapters/outbound/auth/env-allowlist-policy.ts` + `src/cli/doctor.ts`.
4. **Add deterministic unit tests** under `tests/adapters/` (no live external tokens needed in CI).

---

## Adding a New Agent Engine (`AgentPort`)

1. Implement [AgentPort](src/core/ports/agent-port.ts) under `src/adapters/outbound/<engine>/`.
2. Reuse `resolveCliBinary` (`src/adapters/outbound/antigravity/binary-resolver.ts`) and `runCliProcess` (`src/adapters/outbound/shared/cli-process.ts`) for cross-platform subprocess handling.
3. Register the new `AGENT_ENGINE` option in `src/bootstrap/config.ts`, `src/main.ts`, and `src/cli/doctor.ts`.

## Guidelines

- Keep `src/core/` free of external SDK imports.
- Never commit secrets, `.env`, or `users.json` in PRs or test fixtures.
- Add or update unit tests for any non-trivial logic or parser changes.
