# Connecting Services

All remote channels use outbound connections (long-polling, Gateway WebSocket, or IMAP IDLE + SMTP), so you never need to expose ports, configure reverse proxies, or register public webhooks.

> **Fastest way to configure `.env`:** Run `npm run setup` for an interactive wizard (including automatic Telegram user ID capture when you send `/start`).

---

## 1. Telegram (`grammy` long-polling)

1. Open [@BotFather](https://t.me/BotFather) on Telegram and run `/newbot`.
2. Copy the bot token into `.env`:
   ```ini
   TELEGRAM_BOT_TOKEN=1234567890:your_bot_token_here
   ```
3. Find your numeric Telegram user ID (for example via `@userinfobot`) and add it to `.env` or `users.json`:
   ```ini
   ALLOWLIST_TELEGRAM=123456789
   ```
4. **Verify:** Run `npm run doctor` (should report `[OK] Telegram: bot token configured`), start the harness, and send `/status` to your bot.

**Notes:**
- Supports regular chats, forum topics (`chatId:topicId`), photos, documents, voice notes, and audio attachments.
- Long replies are automatically split into chunks of `<= 4096` characters.

---

## 2. Discord (`discord.js` Gateway)

1. Go to the [Discord Developer Portal](https://discord.com/developers/applications) and click **New Application**.
2. Open **Bot**:
   - Click **Reset Token** and copy it to `.env` as `DISCORD_BOT_TOKEN=...`.
   - Scroll to **Privileged Gateway Intents** and enable **Message Content Intent** (required to read messages in server channels without `@mention`; DMs work either way).
3. Open **OAuth2 -> URL Generator**:
   - Scopes: check `bot`.
   - Bot Permissions: check `View Channels`, `Send Messages`, `Send Messages in Threads`, `Attach Files`, and `Read Message History`.
   - Open the generated URL and invite the bot to your server (you must share at least one server with the bot to send it DMs).
4. Copy your numeric Discord User ID:
   - In Discord: **User Settings -> Advanced -> Developer Mode** (ON) -> right-click your profile -> **Copy User ID**.
   - Add it to `ALLOWLIST_DISCORD` in `.env` or `discord` in `users.json`:
     ```ini
     DISCORD_BOT_TOKEN=your_discord_bot_token_here
     ALLOWLIST_DISCORD=123456789012345678
     ```
5. **Verify:** Start the harness and check `data/logs/harness.log` for `Discord gateway connected`, then DM the bot `/status`.

**Notes:**
- Leading bot mentions (`<@botId>` / `<@!botId>`) are stripped automatically.
- Each DM channel, server channel, and Discord thread has an isolated `threadId` (`channelId`), maintaining separate Antigravity `conversationId` sessions.
- Long replies are split into chunks of `<= 2000` characters; outbound attachments are sent in batches of up to 10 files.

---

## 3. WhatsApp (`@whiskeysockets/baileys`)

Uses WhatsApp Web's multi-device protocol as a linked companion device—no Meta Business API approval required.

1. Enable WhatsApp in `.env` and add authorized phone numbers with country code (or configure `"whatsapp"` in `users.json`):
   ```ini
   ENABLE_WHATSAPP=true
   WHATSAPP_AUTH_DIR=./data/whatsapp-auth
   ALLOWLIST_WHATSAPP=34612345678
   ```
2. Run interactively **once** (`npm run dev` or `npm run build && npm run start`) and scan the terminal QR code under **WhatsApp -> Linked Devices -> Link a Device**.
3. Credentials persist in `WHATSAPP_AUTH_DIR`, so future daemon runs (`npm run daemon:start`) reconnect automatically without re-scanning.

**Notes:**
- Phone numbers accept E.164 (`+34 612-345-678`), bare digits (`34612345678`), or full `@s.whatsapp.net` JIDs.
- Supports text, images, documents, audio, and video attachments (`<= 20 MB`), plus chunked replies (`<= 4096` chars).

---

## 4. Gmail / Email (`imapflow` + `nodemailer`)

Using a dedicated Gmail mailbox for the agent (e.g. `myagent@gmail.com`) is recommended so personal mail stays separate. If sharing an inbox, set `EMAIL_SUBJECT_PREFIX` to filter agent requests.

1. On the bot's Google account, enable **2-Step Verification** in Google Account Security.
2. Create an **App Password** (*Google Account -> Security -> App Passwords*).
3. Configure `.env`:
   ```ini
   EMAIL_ADDRESS=my-agent-bot@gmail.com
   EMAIL_APP_PASSWORD=xxxx xxxx xxxx xxxx
   EMAIL_IMAP_HOST=imap.gmail.com
   EMAIL_IMAP_PORT=993
   EMAIL_SMTP_HOST=smtp.gmail.com
   EMAIL_SMTP_PORT=465
   EMAIL_SUBJECT_PREFIX=
   EMAIL_POLL_INTERVAL_MS=20000
   ALLOWLIST_GMAIL=you@gmail.com
   ```
4. **Verify:** Run `npm run doctor` and send an email from your authorized address (`ALLOWLIST_GMAIL` or `users.json`) to `EMAIL_ADDRESS` with `/status`.

**How conversation continuity works on Email:**
- Inbound emails are grouped using Gmail's native `X-GM-THRID` (`gm-<threadId>`) when available, falling back to `References` / `In-Reply-To` / `Message-ID`.
- Replies include `In-Reply-To` and full `References` chains plus normalized `Re:` subjects so Gmail keeps every turn in the same thread.
- Replying to the bot's message strips quoted attribution history (English, Spanish, French, German, including wrapped 2-line Gmail headers) and resumes the exact `agy --conversation <id>` session.

---

## 5. Multi-User Sandboxing (`users.json`)

When `users.json` exists in the repository root (or at `USERS_CONFIG_PATH`), it replaces single-owner `.env` `ALLOWLIST_*` rules and **hot-reloads automatically** when edited (no daemon restart required). Copy `users.example.json` to `users.json`:

```json
[
  {
    "id": "owner",
    "workspaceDir": "C:/path/to/main-workspace",
    "allowedWorkspaces": [
      "C:/path/to/main-workspace",
      "C:/path/to/projects"
    ],
    "allowedModes": ["accept-edits", "auto", "plan", "bypass"],
    "defaultMode": "bypass",
    "channels": {
      "telegram": ["123456789"],
      "discord": ["123456789012345678"],
      "gmail": ["owner@gmail.com"]
    }
  },
  {
    "id": "guest",
    "workspaceDir": "C:/path/to/guest-sandbox",
    "allowedModes": ["plan", "accept-edits", "auto", "bypass"],
    "defaultMode": "bypass",
    "agyHome": "C:/path/to/isolated-agy-home",
    "channels": {
      "gmail": ["guest@gmail.com"]
    }
  }
]
```

- Every user's threads are namespaced under `<id>:<channel>:<threadId>` in `data/sessions.json`.
- Users can change their personal mode at any time via `/mode <plan|accept-edits|auto|bypass|yolo>` within their `allowedModes`.
- Setting `agyHome` isolates `HOME` / `USERPROFILE` when spawning `agy`, separating Antigravity credentials and agent profiles per tenant.
