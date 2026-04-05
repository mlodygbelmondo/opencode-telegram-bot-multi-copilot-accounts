const { spawn } = require('child_process');
const { send, edit } = require('./bot');
const config = require('./config');

// chatId -> { process, startTime, taskText, sessionId, progressMessageId, lastProgressText, phase }
const activeTasks = new Map();

const STREAM_INTERVAL_MS = 10_000;
const OUTPUT_PREVIEW_LEN = 3600;

function formatDuration(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}

// Strip ANSI escape codes so terminal formatting doesn't pollute Telegram messages.
function stripAnsi(text) {
  return text.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '');
}

function runTask(chatId, taskText, options = {}) {
  if (activeTasks.has(chatId)) return false;

  const { cwd, model, sessionId, variant, agent, command, onSession, logPrefs } = options;
  const logsEnabled = {
    thinking: Boolean(logPrefs?.thinking),
    toolCalls: Boolean(logPrefs?.toolCalls),
    skills: Boolean(logPrefs?.skills),
  };
  const args = ['run', '--format', 'json'];
  
  const selectedModel = model || config.defaultModel;
  if (selectedModel) {
    args.push('-m', selectedModel);
  }

  if (sessionId) {
    args.push('-s', sessionId);
  }

  if (variant) {
    args.push('--variant', variant);
  }

  if (agent) {
    args.push('--agent', agent);
  }

  if (command) {
    args.push('--command', command);
  }
  
  args.push(taskText);

  const env = { ...process.env, TERM: 'dumb' };

  const proc = spawn('opencode', args, {
    cwd,
    shell: true,
    env,
    // Close stdin so opencode doesn't block waiting for input from the pipe.
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const startTime = Date.now();
  activeTasks.set(chatId, {
    process: proc,
    startTime,
    taskText,
    sessionId: sessionId || null,
    progressMessageId: null,
    lastProgressText: '',
    phase: 'running',
  });

  let outputBuffer = '';
  let thinkingBuffer = '';
  let toolCallsBuffer = '';
  let skillsBuffer = '';
  let lastSendTime = Date.now();
  let jsonRemainder = '';
  let announcedSessionId = sessionId || null;

  function appendLine(section, text) {
    if (!text) return;
    const clean = stripAnsi(String(text)).trim();
    if (!clean) return;
    if (section === 'thinking') thinkingBuffer += `${clean}\n`;
    if (section === 'toolCalls') toolCallsBuffer += `${clean}\n`;
    if (section === 'skills') skillsBuffer += `${clean}\n`;
  }

  function rememberSession(id) {
    if (!id || id === announcedSessionId) return;
    announcedSessionId = id;
    const task = activeTasks.get(chatId);
    if (task) task.sessionId = id;
    if (typeof onSession === 'function') onSession(id);
  }

  function handleJsonLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;

    try {
      const evt = JSON.parse(trimmed);
      if (evt.sessionID) rememberSession(evt.sessionID);
      if (evt.type === 'text' && typeof evt.part?.text === 'string') {
        outputBuffer += `${evt.part.text}\n`;
      }

      if (logsEnabled.thinking && evt.type === 'thinking' && typeof evt.part?.text === 'string') {
        appendLine('thinking', evt.part.text);
      }

      if (logsEnabled.toolCalls && evt.type === 'tool_use') {
        const tool = evt.part?.tool || 'unknown';
        const status = evt.part?.state?.status || 'unknown';
        appendLine('toolCalls', `${tool} (${status})`);
      }

      if (logsEnabled.skills && evt.type === 'tool_use' && evt.part?.tool === 'skill') {
        const name = evt.part?.state?.input?.name || 'unknown';
        appendLine('skills', `Loaded: ${name}`);
      }

      if (logsEnabled.thinking && evt.type === 'step_finish') {
        const reasoningTokens = evt.part?.tokens?.reasoning;
        if (typeof reasoningTokens === 'number' && reasoningTokens > 0) {
          appendLine('thinking', `reasoning tokens: ${reasoningTokens}`);
        }
      }
    } catch {
      outputBuffer += `${trimmed}\n`;
    }
  }

  // Build the progress card text from current buffers
  function buildProgressText() {
    const task = activeTasks.get(chatId);
    const elapsed = formatDuration(Date.now() - startTime);
    const sessionLine = announcedSessionId ? `Session: ${announcedSessionId}\n` : '';

    const sections = [];

    const outputClean = stripAnsi(outputBuffer).trim();
    if (outputClean) {
      sections.push(`Output:\n${outputClean.slice(-OUTPUT_PREVIEW_LEN)}`);
    }

    const thinkingClean = stripAnsi(thinkingBuffer).trim();
    if (thinkingClean) {
      sections.push(`Thinking:\n${thinkingClean.slice(-OUTPUT_PREVIEW_LEN)}`);
    }

    const toolCallsClean = stripAnsi(toolCallsBuffer).trim();
    if (toolCallsClean) {
      sections.push(`Tool Calls:\n${toolCallsClean.slice(-OUTPUT_PREVIEW_LEN)}`);
    }

    const skillsClean = stripAnsi(skillsBuffer).trim();
    if (skillsClean) {
      sections.push(`Skills:\n${skillsClean.slice(-OUTPUT_PREVIEW_LEN)}`);
    }

    const phase = task?.phase || 'running';
    const phaseLabel = phase === 'running' ? `Running (${elapsed})` : phase;

    let text = `${phaseLabel}\n${sessionLine}`;
    if (sections.length > 0) {
      text += '\n' + sections.join('\n\n');
    }
    return text;
  }

  // Serializes all upsert calls so progressMessageId is always set
  // before the next upsert runs.
  let upsertChain = Promise.resolve();

  // Send or edit the single progress message. Never call directly —
  // always go through enqueueUpsert to avoid races.
  async function doUpsert(text) {
    const task = activeTasks.get(chatId);
    if (!task) return;
    if (text === task.lastProgressText) return;
    task.lastProgressText = text;

    if (task.progressMessageId) {
      const ok = await edit(chatId, task.progressMessageId, text);
      if (!ok) {
        const sent = await send(chatId, text);
        if (sent?.message_id) task.progressMessageId = sent.message_id;
      }
    } else {
      const sent = await send(chatId, text);
      if (sent?.message_id) task.progressMessageId = sent.message_id;
    }
  }

  function enqueueUpsert(text) {
    upsertChain = upsertChain.then(() => doUpsert(text));
    return upsertChain;
  }

  function hasContent() {
    return stripAnsi(outputBuffer).trim() || stripAnsi(thinkingBuffer).trim() ||
           stripAnsi(toolCallsBuffer).trim() || stripAnsi(skillsBuffer).trim();
  }

  function flushBuffer() {
    if (!hasContent()) return;
    enqueueUpsert(buildProgressText());
    lastSendTime = Date.now();
  }

  proc.stdout.on('data', (data) => {
    jsonRemainder += data.toString();
    const lines = jsonRemainder.split('\n');
    jsonRemainder = lines.pop() || '';
    for (const line of lines) {
      handleJsonLine(line);
    }
    const totalLen = outputBuffer.length + thinkingBuffer.length + toolCallsBuffer.length + skillsBuffer.length;
    if (Date.now() - lastSendTime > STREAM_INTERVAL_MS || totalLen > OUTPUT_PREVIEW_LEN) {
      flushBuffer();
    }
  });

  proc.stderr.on('data', (data) => {
    const text = stripAnsi(data.toString()).trim();
    if (text) {
      outputBuffer += `[stderr] ${text.slice(0, 500)}\n`;
      flushBuffer();
    }
  });

  proc.on('close', (code) => {
    const task = activeTasks.get(chatId);
    if (jsonRemainder.trim()) {
      handleJsonLine(jsonRemainder);
    }

    // Final flush — enqueue onto the chain, then clean up after it resolves
    if (task) task.phase = code === 0 ? 'done' : 'failed';
    if (hasContent()) {
      enqueueUpsert(buildProgressText());
    }

    upsertChain.then(() => {
      activeTasks.delete(chatId);
      const elapsed = formatDuration(Date.now() - startTime);
      if (code === 0) {
        send(chatId, `Done (${elapsed})\n${taskText}`);
      } else {
        send(chatId, `Failed (exit ${code}, ${elapsed})\n${taskText}`);
      }
    });
  });

  proc.on('error', (err) => {
    const task = activeTasks.get(chatId);
    if (task) task.phase = 'failed';
    activeTasks.delete(chatId);
    send(chatId, `Spawn error: ${err.message}`);
  });

  return true;
}

function getTask(chatId) {
  return activeTasks.get(chatId) || null;
}

function stopTask(chatId) {
  const task = activeTasks.get(chatId);
  if (!task) return false;
  task.phase = 'stopped';
  task.process.kill('SIGTERM');
  activeTasks.delete(chatId);
  return true;
}

function stopAll() {
  for (const [chatId, task] of activeTasks) {
    task.process.kill('SIGTERM');
    activeTasks.delete(chatId);
  }
}

module.exports = { runTask, getTask, stopTask, stopAll, formatDuration };
