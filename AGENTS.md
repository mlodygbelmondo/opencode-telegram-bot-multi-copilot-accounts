# AGENTS

## What This Is

Telegram bot that lets you control OpenCode from your phone. Polling-based (no VPS, no webhooks, no paid infra). PC must be on; phone is control-only.

Flow: Phone -> Telegram -> Bot on PC -> OpenCode -> result back to Telegram.

## Project Layout

```
src/
  index.js          # entrypoint - wires config, bot, commands
  config.js         # loads .env, validates required vars, exports frozen object
  bot.js            # creates TelegramBot instance, auth guard middleware
  task-runner.js    # spawns opencode process, streams output, emits events
  commands.js       # registers command handlers, menus, profile state
  profile-store.js  # persists user profiles to data/chat-state.json
.env                # actual secrets (never committed)
.env.example        # template for .env
```

## Commands

```bash
npm install        # install deps
npm start          # run bot
npm run dev        # run with --watch (auto-restart on file change)
```

## Coding Rules

Keep it stupid simple. This is a small CLI bot, not a framework.

1. **Single responsibility** - each file does one thing. Config loads config. Bot creates bot. TaskRunner runs tasks. Commands register commands.
2. **No abstractions until the third use** - do not create base classes, factories, or registries. Plain functions and objects.
3. **Fail loudly** - if a required env var is missing, crash at startup with a clear message. Do not silently default.
4. **No magic** - no dynamic requires, no metaprogramming, no decorators. A grep for a function name should find its definition.
5. **Flat over nested** - early returns, guard clauses. Max 2 levels of nesting inside a function.
6. **Dependencies are liability** - every npm package is a risk. Only add one if it saves >50 lines of non-trivial code.
7. **State lives in one place** - active tasks are in a Map in task-runner.js. Selected dirs are in a Map in commands.js. Nothing else holds mutable state.
8. **Config from env only** - all configuration comes from environment variables loaded via .env. No CLI flags, no JSON config files.
9. **Telegram limits are real** - messages max 4096 chars. Respect rate limits. Truncate output, don't buffer infinitely.
10. **No comments that restate code** - if code needs a comment, it should explain *why*, not *what*.

## Gotchas

- `BOT_TOKEN` and `ALLOWED_CHAT_ID` go in `.env`, never in source files.
- `opencode run` outputs to stdout. The `--format json` flag gives structured events (we use `--format json`).
- Telegram `parse_mode: 'Markdown'` is fragile with special chars in code output. Escape or skip formatting when forwarding raw output.
- `spawn` with `shell: true` is intentional for opencode invocation. Do not pass unsanitized user input as shell arguments.
- macOS is the primary target. Do not assume WSL paths or Linux-only behavior.

## Change Guardrails

- Preserve the async flow: accept task -> run opencode -> stream progress -> send final status.
- One active task per chat. Do not add concurrency without explicit request.
- Keep the bot stateless across restarts (no persistence layer in MVP).
- Profile state (settings, session) is persisted in `data/chat-state.json` via profile-store.js.
