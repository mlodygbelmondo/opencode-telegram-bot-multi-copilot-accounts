# OpenCode Telegram Bot

Control OpenCode from your phone through Telegram.

This project runs on your computer (macOS-first), polls Telegram for new messages, executes `opencode` tasks, and sends progress/results back to chat.

Important: this version requires an OpenCode build that includes multi-copilot-accounts support (for example, `mlodygbelmondo/opencode` on branch `opencode`).

Flow:

`Phone -> Telegram -> Bot on your computer -> OpenCode CLI -> Telegram`

No VPS. No webhooks. No open ports.

## What you get

- Run OpenCode tasks from Telegram with `/run <task>` or plain text messages.
- Live progress streaming while a task is running.
- One-tap controls in chat (`Settings`, `New Session`, `Status`, `Stop Task`).
- Model, thinking level, account, agent mode, and working directory selection.
- Log visibility controls under `Options -> Logs` (thinking, tool calls, skills).
- Session continuity: follow-up prompts reuse the same OpenCode session by default.
- Profile persistence: settings and session are saved per Telegram user and reused across chats.
- Access control: only one allowed chat ID can use the bot.
- Startup ping, runtime status, stop control, and in-chat log viewer.

## Key features in detail

### 1) Remote task execution

- Starts OpenCode with JSON output: `opencode run --format json`.
- For each chat, only one active task is allowed at a time.
- Shows final state with elapsed time and success/failure.

### 2) Output streaming tuned for Telegram

- Streams output previews during execution (every 10s, or sooner if buffer is large).
- Strips ANSI terminal codes so messages are readable in Telegram.
- Handles Telegram message length limits by truncating long output safely.

### 3) Settings panel (inline buttons)

- `Model`: choose from recently used models (with sensible fallback list).
- `Think`: variant levels shown based on selected model/provider.
- `Account`: select GitHub Copilot account from local OpenCode auth.
- `Agent`: `build` (coding) or `plan` (read-only analysis).
- `Dir`: browse directories and pick task working directory.

### 4) Session awareness

- Captures OpenCode `sessionID` from JSON events.
- Reuses that session for next tasks in the same chat.
- `/new` resets session state and starts a fresh conversation.

### 5) Log controls (Options -> Logs)

- `Thinking Logs`: include thinking/reasoning snippets when available.
- `Tool Calls`: include a compact list of tool invocations with status.
- `Skills`: include loaded skill names.
- All three toggles are simple on/off and are profile-level persistent.

### 6) Safety and simplicity

- Hard auth gate with `ALLOWED_CHAT_ID`.
- Environment-only config, fail-fast startup validation.
- Profile state is persisted per user in `data/chat-state.json` (survives restarts).

## Requirements

- Node.js 18+
- npm
- OpenCode CLI installed and available in `PATH`
- Telegram app on your phone
- A Telegram bot token from BotFather

Optional but useful:

- `sqlite3` CLI (used to read recent model history from OpenCode DB)

## Quick start

### 1) Telegram setup (first time only)

#### Step A: Create bot with BotFather

1. Open Telegram on your phone.
2. Search for `@BotFather` (official Telegram bot).
3. Send `/newbot`.
4. Set a display name (for example, `OpenCode Remote`).
5. Set a username that ends with `bot` (for example, `opencode_remote_bot`).
6. Copy the API token BotFather returns.

You can always get the token later from BotFather:

- `/mybots` -> choose your bot -> `API Token`.

#### Step B: Start a chat with your bot

1. Search for your bot by username (for example, `@opencode_remote_bot`).
2. Open chat and press `Start`.
3. Send any message (for example, `hello`).

This first message is required so Telegram includes your chat in updates.

#### Step C: Get your chat ID (used as `ALLOWED_CHAT_ID`)

Run:

```bash
curl "https://api.telegram.org/bot<YOUR_BOT_TOKEN>/getUpdates"
```

Find `message.chat.id` in the JSON response.

- Private chat IDs are usually positive (example: `123456789`).
- Group/supergroup IDs are negative (example: `-1001234567890`).

Use that exact value in `.env` as `ALLOWED_CHAT_ID`.

#### Step D (optional): Group usage notes

If you want to use the bot inside a group:

1. Add bot to the group.
2. Disable privacy mode in BotFather (`/mybots` -> Bot Settings -> Group Privacy -> Turn off), otherwise normal messages may be hidden from the bot.
3. Send a group message and re-run `getUpdates` to capture the group chat ID.

### 2) Configure environment

```bash
cp .env.example .env
```

Set values in `.env`:

```env
BOT_TOKEN=your_bot_token_here
ALLOWED_CHAT_ID=your_chat_id_here
```

Notes:

- `BOT_TOKEN` and `ALLOWED_CHAT_ID` are required.
- `OPENCODE_MODEL` is optional. If omitted, OpenCode default is used.

### 3) Install and run

```bash
npm install
npm start
```

Dev mode (auto-restart on source changes):

```bash
npm run dev
```

### 4) Verify

In Telegram:

1. Send `/start`
2. Send `/status`
3. Send `/run say hello and print current directory`

You should receive startup/status/task progress messages.

## Command reference

| Command | Description |
| --- | --- |
| `/start` | Show welcome text, current settings, and keyboard |
| `/run <task>` | Execute a task |
| `/options` | Open settings dashboard |
| `/model` | Open model picker |
| `/think` | Open thinking variant picker |
| `/account` | Open GitHub Copilot account picker |
| `/agent` | Choose agent mode (`build` or `plan`) |
| `/dir` | Open directory browser |
| `/dir /absolute/path` | Jump directly to a specific directory |
| `/new` | Reset current session (fresh conversation) |
| `/status` | Show running task status |
| `/stop` | Stop active task |
| `/log` | Show recent in-memory logs |

Also supported:

- Plain text messages are treated as tasks.
- Reply keyboard shortcuts: `Settings`, `New Session`, `Status`, `Stop Task`.

## How options affect task runs

When you start a task, the bot builds OpenCode arguments from your current settings:

- `Model` -> `-m <model>`
- `Session` -> `-s <sessionId>`
- `Think` -> `--variant <variant>`
- `Agent` -> `--agent <agent>` (only when not `build`)
- `Dir` -> process working directory (`cwd`)

If a GitHub Copilot account is selected and the model starts with `github-copilot/`, the selected account is injected into the model prefix automatically.

## Project structure

```text
src/
  index.js          # entrypoint: config + bot + commands
  config.js         # env loading and validation
  bot.js            # Telegram bot instance, auth guard, send/log helpers
  task-runner.js    # OpenCode process execution + streaming + task map
  commands.js       # command handlers, menus, chat-level state
  profile-store.js  # persists user profiles to data/chat-state.json
.env.example        # env template
```

## Operational behavior

- Startup: sends a "bot started" ping to allowed chat.
- Concurrency: one active task per chat.
- Stop: sends `SIGTERM` to active process.
- Message limits: long messages are truncated for Telegram safety.
- Logging: ring buffer in memory, visible via `/log`.

## Security notes

- Keep `.env` private. Never commit real tokens.
- Restrict bot usage with `ALLOWED_CHAT_ID`.
- The bot is polling-based; no inbound port exposure is required.

## Troubleshooting

### Bot exits immediately with env error

Check `.env` values. Required keys:

- `BOT_TOKEN`
- `ALLOWED_CHAT_ID`

### Polling conflict (HTTP 409)

Another instance of the same bot is already running. Stop the duplicate process.

### `/account` shows no Copilot accounts

Log in with OpenCode provider auth first:

```bash
opencode providers login
```

### Tasks do not start

- Verify `opencode` is installed and in `PATH`.
- Run a local sanity check in terminal:

```bash
opencode run "say hello"
```

### `/dir <path>` says directory does not exist

Use an absolute path and verify it exists on the machine running the bot.

## Development

Scripts:

```bash
npm start
npm run dev
```

Dependencies are intentionally minimal:

- `node-telegram-bot-api`
- `dotenv`

## Notes and limits

- This bot is intentionally simple and local-first.
- State is persisted per Telegram user profile in `data/chat-state.json` (survives restarts).
- It is built for controlling OpenCode from phone, not replacing your full desktop workflow.
