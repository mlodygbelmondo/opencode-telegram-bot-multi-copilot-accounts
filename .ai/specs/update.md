## Non-goals

- No multi-task concurrency changes (still one active task per chat).
- No persistence/database changes.
- No new npm dependencies.
- No major command/menu redesign.

## Functional Requirements

### FR1 — Live Progress Card
- On first output, send a progress message like:
  - status (running)
  - elapsed time
  - optional session id
  - latest output preview
- Save progressMessageId in task state.
- Next updates edit this same message.

### FR2 — Event-driven Updates
- Aggregate output from text, optional logs (thinking, tool_use, skill).
- Update at interval OR when important event occurs.
- Important events:
  - stderr received
  - process close (success/fail)
  - stop requested

### FR3 — Safe Edit Fallback
- If message edit fails, send a new message and replace progressMessageId.
- Keep truncation protection for Telegram 4096-char limit.

### FR4 — Final Recap
- Always send final summary:
  - Done (Xm Ys) or Failed (exit N, Xm Ys)
  - original task text
- Progress message stays as historical context (no delete needed).

## Implementation Plan (Simple Tasks)

- [ ] **Task 1: Add edit helper in src/bot.js**
  - Add edit(chatId, messageId, text, opts) wrapper.
  - Apply same length truncation strategy as send.
  - Return Promise and log failures.

- [ ] **Task 2: Extend task state in src/task-runner.js**
  - Add fields per active task:
    - progressMessageId: number | null
    - lastProgressText: string
    - phase: 'running' | 'done' | 'failed' | 'stopped'
  - Keep existing fields unchanged.

- [ ] *Task 3: Replace multi-message flush with upsert progress*
  - Add helper upsertProgress(chatId, text):
    - if no progressMessageId => send new progress message
    - else => edit existing message
    - on edit error => send new and replace id
  - Only call when generated text differs from lastProgressText.

- [ ] *Task 4: Keep final completion message*
  - Retain existing success/failure end message logic.
  - Ensure buffers flush once before final summary.

- [ ] **Task 5: Update /status output in src/commands.js**
  - Include phase if available.
  - Keep existing elapsed/task/session details.

## Suggested Progress Message Format

text
Running (1m 12s)
Session: abc123

Output:
<latest output preview>

Thinking:
<optional, if enabled>

Tool Calls:
<optional, if enabled>

Skills:
<optional, if enabled>

## Acceptance Criteria

1. During a normal long task, chat gets at most:
   - 1 start message
   - 1 repeatedly edited progress message
   - 1 final result message
2. Progress remains readable and updates roughly every 8-10s.
3. stderr/failure appears quickly (no long delay).
4. If edit fails, progress still continues via fallback send.
5. /status shows useful current state while task is running.

## Manual Test Checklist

1. Run a short task (/run say hello) and verify quick done flow.
2. Run a long task and confirm progress message is edited (not spammed).
3. Enable log toggles and verify optional sections render correctly.
4. Trigger stderr (invalid command/task) and verify fast visibility.
5. Stop active task with /stop and verify clean stop/final status.

## Constraints

- Keep code simple and local to:
  - src/bot.js
  - src/task-runner.js
  - src/commands.js
- No new abstractions unless reused multiple times.
- Preserve current one-task-per-chat behavior.
```