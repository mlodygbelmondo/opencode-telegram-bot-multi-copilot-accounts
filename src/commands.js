const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');
const { bot, isAllowed, send, log, getRecentLogs } = require('./bot');
const { runTask, getTask, stopTask, formatDuration } = require('./task-runner');
const config = require('./config');
const { loadProfiles, saveProfiles } = require('./profile-store');

// ---------------------------------------------------------------------------
// Persisted state per user profile (Telegram user id)
// ---------------------------------------------------------------------------
const profiles = loadProfiles();
const optionsMessages = new Map(); // chatId -> messageId of the active options panel

const OPENCODE_DB = path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db');
const OPENCODE_AUTH = path.join(os.homedir(), '.local', 'share', 'opencode', 'auth.json');
const OPENCODE_COMMANDS_DIR = path.join(os.homedir(), '.config', 'opencode', 'commands');

// ---------------------------------------------------------------------------
// State accessors
// ---------------------------------------------------------------------------
function profileIdFromMessage(msg) {
  return String(msg?.from?.id || msg?.chat?.id);
}

function profileIdFromQuery(query) {
  return String(query?.from?.id || query?.message?.chat?.id);
}

function ensureProfile(profileId) {
  if (!profiles[profileId] || typeof profiles[profileId] !== 'object' || Array.isArray(profiles[profileId])) {
    profiles[profileId] = {};
  }

  if (!profiles[profileId].logs || typeof profiles[profileId].logs !== 'object' || Array.isArray(profiles[profileId].logs)) {
    profiles[profileId].logs = {};
  }

  const logs = profiles[profileId].logs;
  if (typeof logs.thinking !== 'boolean') logs.thinking = false;
  if (typeof logs.toolCalls !== 'boolean') logs.toolCalls = false;
  if (typeof logs.skills !== 'boolean') logs.skills = false;

  return profiles[profileId];
}

function persistProfiles() {
  saveProfiles(profiles);
}

function currentDir(profileId) {
  const profile = ensureProfile(profileId);
  return profile.dir || process.cwd();
}

function currentModel(profileId) {
  const profile = ensureProfile(profileId);
  return profile.model || config.defaultModel || 'default';
}

function currentAccount(profileId) {
  const profile = ensureProfile(profileId);
  return profile.account || 'default';
}

function currentVariant(profileId) {
  const profile = ensureProfile(profileId);
  return profile.variant || null;
}

function currentAgent(profileId) {
  const profile = ensureProfile(profileId);
  return profile.agent || 'build';
}

function currentSession(profileId) {
  const profile = ensureProfile(profileId);
  return profile.sessionId || null;
}

function currentLogs(profileId) {
  const profile = ensureProfile(profileId);
  return profile.logs;
}

function setProfileValue(profileId, key, value) {
  const profile = ensureProfile(profileId);
  if (value === null || value === undefined || value === '') {
    delete profile[key];
  } else {
    profile[key] = value;
  }
  persistProfiles();
}

function setLogPreference(profileId, key, value) {
  const profile = ensureProfile(profileId);
  profile.logs[key] = Boolean(value);
  persistProfiles();
}

// ---------------------------------------------------------------------------
// Data sources
// ---------------------------------------------------------------------------
function getRecentModels() {
  try {
    const query = "SELECT DISTINCT json_extract(data,'$.providerID')||'/'||json_extract(data,'$.modelID') FROM message WHERE json_extract(data,'$.role')='assistant' AND json_extract(data,'$.modelID') IS NOT NULL ORDER BY time_created DESC LIMIT 50;";
    const out = execSync(`sqlite3 "${OPENCODE_DB}" "${query}"`, { encoding: 'utf8', timeout: 3000 }).trim();
    const rows = out.split('\n').filter(Boolean);
    return [...new Set(rows)].slice(0, 10);
  } catch {
    return [];
  }
}

function getCopilotAccounts() {
  try {
    const auth = JSON.parse(fs.readFileSync(OPENCODE_AUTH, 'utf8'));
    return Object.entries(auth)
      .filter(([key]) => key.startsWith('github-copilot:'))
      .map(([key, val]) => ({
        key,
        suffix: key.replace('github-copilot:', ''),
        accountId: val.accountId || key,
      }));
  } catch {
    return [];
  }
}

// Variant options are provider-specific. Wrong values get silently ignored.
function getVariantOptions(model) {
  if (!model || model === 'default') {
    return [
      { value: 'none', label: 'Off' },
      { value: 'thinking', label: 'Thinking' },
    ];
  }

  const isCopilot = model.includes('github-copilot');
  const isClaude = model.includes('claude');
  const isAdaptive = /claude.*(4\.6|4-6)/.test(model);

  // GitHub Copilot: Claude gets a single "thinking" variant (budget 4000)
  if (isCopilot && isClaude) {
    return [
      { value: 'none', label: 'Off' },
      { value: 'thinking', label: 'Thinking' },
    ];
  }

  const isGPT = /gpt|o[1-9]/.test(model);

  // GitHub Copilot + GPT: low/medium/high, plus xhigh for newer models (5.x, codex)
  if (isCopilot && isGPT) {
    const opts = [
      { value: 'none', label: 'Off' },
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
      { value: 'xhigh', label: 'XHigh' },
    ];
    return opts;
  }

  // GitHub Copilot: Gemini and other non-Claude/non-GPT have no variants
  if (isCopilot) {
    return [
      { value: 'none', label: 'Off' },
    ];
  }

  // Adaptive Claude (4.6) via direct Anthropic/Bedrock/Gateway
  if (isClaude && isAdaptive) {
    return [
      { value: 'none', label: 'Off' },
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
      { value: 'max', label: 'Max' },
    ];
  }

  // Standard Claude via direct Anthropic
  if (isClaude) {
    return [
      { value: 'none', label: 'Off' },
      { value: 'high', label: 'High' },
      { value: 'max', label: 'Max' },
    ];
  }

  // Generic (direct OpenAI, OpenRouter, etc.)
  return [
    { value: 'none', label: 'Off' },
    { value: 'low', label: 'Low' },
    { value: 'medium', label: 'Medium' },
    { value: 'high', label: 'High' },
    { value: 'xhigh', label: 'XHigh' },
  ];
}

// Discover opencode slash commands from ~/.config/opencode/commands/
function getOpenCodeCommands() {
  try {
    const files = fs.readdirSync(OPENCODE_COMMANDS_DIR)
      .filter(f => f.endsWith('.md'))
      .sort();
    return files.map(f => {
      const content = fs.readFileSync(path.join(OPENCODE_COMMANDS_DIR, f), 'utf8');
      const name = f.replace(/\.md$/, '');
      // Parse YAML frontmatter for description
      let description = name;
      const fmMatch = content.match(/^---\s*\n([\s\S]*?)\n---/);
      if (fmMatch) {
        const descLine = fmMatch[1].match(/^description:\s*(.+)$/m);
        if (descLine) description = descLine[1].trim();
      }
      return { name, description };
    });
  } catch {
    return [];
  }
}

const FALLBACK_MODELS = [
  'github-copilot/claude-sonnet-4.6',
  'github-copilot/claude-opus-4.6',
  'github-copilot/gemini-2.5-pro',
  'github-copilot/gpt-4.1',
  'github-copilot/gpt-4o',
];

const AGENT_OPTIONS = [
  { value: 'build', label: 'Build (code)' },
  { value: 'plan', label: 'Plan (read-only)' },
];

// ---------------------------------------------------------------------------
// Reply keyboard (always visible at bottom of chat)
// ---------------------------------------------------------------------------
const REPLY_KEYBOARD = {
  keyboard: [
    [{ text: 'Settings' }, { text: 'Commands' }, { text: 'New Session' }],
    [{ text: 'Status' }, { text: 'Stop Task' }],
  ],
  resize_keyboard: true,
  is_persistent: true,
};

function sendWithKeyboard(chatId, text, opts = {}) {
  send(chatId, text, { ...opts, reply_markup: REPLY_KEYBOARD });
}

function formatLogsSummary(logs) {
  const thinking = logs.thinking ? 'on' : 'off';
  const toolCalls = logs.toolCalls ? 'on' : 'off';
  const skills = logs.skills ? 'on' : 'off';
  return `thinking:${thinking}, tools:${toolCalls}, skills:${skills}`;
}

// ---------------------------------------------------------------------------
// Options menu (settings dashboard)
// ---------------------------------------------------------------------------
function sendOptionsMenu(chatId, profileId, messageIdToEdit = null) {
  const model = currentModel(profileId);
  const variant = currentVariant(profileId);
  const account = currentAccount(profileId);
  const agent = currentAgent(profileId);
  const dir = currentDir(profileId);
  const session = currentSession(profileId);
  const logs = currentLogs(profileId);

  const shortDir = dir.length > 40 ? '...' + dir.slice(-37) : dir;

  const text =
    '*Settings*\n\n' +
    `Model: \`${model}\`\n` +
    `Think: \`${variant || 'off'}\`\n` +
    `Account: \`${account}\`\n` +
    `Agent: \`${agent}\`\n` +
    `Dir: \`${shortDir}\`\n` +
    `Session: \`${session || 'new'}\`\n` +
    `Logs: \`${formatLogsSummary(logs)}\``;

  const keyboard = [
    [
      { text: 'Model', callback_data: 'opt:model' },
      { text: 'Think', callback_data: 'opt:think' },
    ],
    [
      { text: 'Account', callback_data: 'opt:account' },
      { text: 'Agent', callback_data: 'opt:agent' },
    ],
    [
      { text: 'Dir', callback_data: 'opt:dir' },
    ],
    [
      { text: 'Logs', callback_data: 'opt:logs' },
    ],
  ];

  if (messageIdToEdit) {
    optionsMessages.set(chatId, messageIdToEdit);
  }

  const opts = { parse_mode: 'Markdown', reply_markup: { inline_keyboard: keyboard } };
  if (messageIdToEdit) {
    bot.editMessageText(text, { chat_id: chatId, message_id: messageIdToEdit, ...opts }).catch(() => {});
  } else {
    bot.sendMessage(chatId, text, opts)
      .then(sent => optionsMessages.set(chatId, sent.message_id))
      .catch(err => console.error('Send failed', err.message));
  }
}

// ---------------------------------------------------------------------------
// Sub-menus (can be standalone or part of options flow)
// ---------------------------------------------------------------------------
function sendModelMenu(chatId, profileId, messageIdToEdit = null, opts = {}) {
  let models = getRecentModels();
  let subtitle = 'Recently used:';

  if (models.length === 0) {
    models = FALLBACK_MODELS;
    subtitle = 'Default models:';
  }

  const current = currentModel(profileId);
  const keyboard = models.map(m => ([{
    text: `${current === m ? '✅ ' : ''}${m}`,
    callback_data: `model:${m}`,
  }]));

  if (opts.backButton) {
    keyboard.push([{ text: '← Back', callback_data: 'opt:back' }]);
  }

  const text = `*Model Selection*\nCurrent: \`${current}\`\n\n${subtitle}`;
  updateOrSendMenu(chatId, messageIdToEdit, text, keyboard);
}

function sendVariantMenu(chatId, profileId, messageIdToEdit = null, opts = {}) {
  const model = currentModel(profileId);
  const current = currentVariant(profileId);
  const options = getVariantOptions(model);

  const keyboard = options.map(opt => ([{
    text: `${(current || 'none') === opt.value ? '✅ ' : ''}${opt.label}`,
    callback_data: `variant:${opt.value}`,
  }]));

  if (opts.backButton) {
    keyboard.push([{ text: '← Back', callback_data: 'opt:back' }]);
  }

  const text = `*Thinking*\nCurrent: \`${current || 'off'}\`\nModel: \`${model}\``;
  updateOrSendMenu(chatId, messageIdToEdit, text, keyboard);
}

function sendAccountMenu(chatId, profileId, messageIdToEdit = null, opts = {}) {
  const accounts = getCopilotAccounts();

  if (accounts.length === 0) {
    send(chatId, 'No GitHub Copilot accounts found.\n\nLog in via: `opencode providers login`', { parse_mode: 'Markdown' });
    return;
  }

  const current = currentAccount(profileId);
  const keyboard = accounts.map(acc => ([{
    text: `${current === acc.key ? '✅ ' : ''}${acc.accountId} (${acc.suffix})`,
    callback_data: `acc:${acc.key}`,
  }]));

  keyboard.push([{
    text: current === 'default' ? '✅ Auto' : 'Auto',
    callback_data: 'acc:default',
  }]);

  if (opts.backButton) {
    keyboard.push([{ text: '← Back', callback_data: 'opt:back' }]);
  }

  const text = `*GitHub Copilot Account*\nCurrent: \`${current}\``;
  updateOrSendMenu(chatId, messageIdToEdit, text, keyboard);
}

function sendAgentMenu(chatId, profileId, messageIdToEdit = null, opts = {}) {
  const current = currentAgent(profileId);
  const keyboard = AGENT_OPTIONS.map(opt => ([{
    text: `${current === opt.value ? '✅ ' : ''}${opt.label}`,
    callback_data: `agent:${opt.value}`,
  }]));

  if (opts.backButton) {
    keyboard.push([{ text: '← Back', callback_data: 'opt:back' }]);
  }

  const text = `*Agent Mode*\nCurrent: \`${current}\`\n\nBuild = full coding agent\nPlan = read-only analysis`;
  updateOrSendMenu(chatId, messageIdToEdit, text, keyboard);
}

function sendDirectoryMenu(chatId, profileId, messageIdToEdit = null, opts = {}) {
  const cwd = currentDir(profileId);
  let dirs = [];
  try {
    dirs = fs.readdirSync(cwd, { withFileTypes: true })
      .filter(dirent => dirent.isDirectory() && !dirent.name.startsWith('.'))
      .map(dirent => dirent.name)
      .sort();
  } catch (err) {
    send(chatId, `Error reading dir: ${err.message}`);
    return;
  }

  const keyboard = [];
  if (cwd !== path.resolve(cwd, '..')) {
    keyboard.push([{ text: '⬆️ Go Up (..)', callback_data: 'cd:..' }]);
  }

  let row = [];
  for (const dir of dirs) {
    // Telegram limits callback_data to 64 bytes. Skip dirs whose names
    // won't fit -- truncating would navigate to a nonexistent path.
    if (dir.length > 55) continue;
    row.push({ text: `📁 ${dir}`, callback_data: `cd:${dir}` });
    if (row.length === 2) { keyboard.push(row); row = []; }
  }
  if (row.length > 0) keyboard.push(row);

  if (opts.backButton) {
    keyboard.push([{ text: '← Back', callback_data: 'opt:back' }]);
  }

  const text = `*Directory:*\n\`${cwd}\``;
  updateOrSendMenu(chatId, messageIdToEdit, text, keyboard);
}

function sendLogsMenu(chatId, profileId, messageIdToEdit = null, opts = {}) {
  const logs = currentLogs(profileId);
  const keyboard = [
    [{
      text: `${logs.thinking ? '✅ ' : ''}Thinking Logs`,
      callback_data: 'log:thinking',
    }],
    [{
      text: `${logs.toolCalls ? '✅ ' : ''}Tool Calls`,
      callback_data: 'log:toolCalls',
    }],
    [{
      text: `${logs.skills ? '✅ ' : ''}Skills`,
      callback_data: 'log:skills',
    }],
  ];

  if (opts.backButton) {
    keyboard.push([{ text: '← Back', callback_data: 'opt:back' }]);
  }

  const text =
    '*Logs*\n' +
    `Thinking: \`${logs.thinking ? 'on' : 'off'}\`\n` +
    `Tool Calls: \`${logs.toolCalls ? 'on' : 'off'}\`\n` +
    `Skills: \`${logs.skills ? 'on' : 'off'}\``;

  updateOrSendMenu(chatId, messageIdToEdit, text, keyboard);
}

function sendCommandsMenu(chatId, profileId) {
  const commands = getOpenCodeCommands();
  if (commands.length === 0) {
    send(chatId, 'No opencode commands found.\n\nAdd `.md` files to `~/.config/opencode/commands/`');
    return;
  }

  const pending = ensureProfile(profileId).pendingCommand || null;
  const keyboard = commands.map(cmd => ([{
    text: `${pending === cmd.name ? '⏳ ' : ''}/${cmd.name}`,
    callback_data: `cmd:${cmd.name}`,
  }]));

  if (pending) {
    keyboard.push([{ text: '✖ Clear pending', callback_data: 'cmd:_clear' }]);
  }

  const pendingLine = pending ? `\nPending: \`/${pending}\` — send args to run` : '';
  const text = `*Commands*${pendingLine}\n\nSelect a command. Your next message becomes its args.`;
  bot.sendMessage(chatId, text, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: keyboard } })
    .catch(err => console.error('Send failed', err.message));
}

function updateOrSendMenu(chatId, messageId, text, keyboard) {
  const opts = { parse_mode: 'Markdown', reply_markup: { inline_keyboard: keyboard } };
  if (messageId) {
    bot.editMessageText(text, { chat_id: chatId, message_id: messageId, ...opts }).catch(() => {});
  } else {
    bot.sendMessage(chatId, text, opts).catch(err => console.error('Send failed', err.message));
  }
}

// ---------------------------------------------------------------------------
// Callbacks (button clicks)
// ---------------------------------------------------------------------------
bot.on('callback_query', (query) => {
  const chatId = query.message.chat.id;
  const profileId = profileIdFromQuery(query);
  ensureProfile(profileId);
  if (!isAllowed(query.message)) return;

  const data = query.data;
  const msgId = query.message.message_id;
  bot.answerCallbackQuery(query.id).catch(() => {});

  const isFromOptions = optionsMessages.get(chatId) === msgId;

  // --- Options navigation (open sub-menu in-place) ---
  if (data === 'opt:model') {
    optionsMessages.set(chatId, msgId);
    sendModelMenu(chatId, profileId, msgId, { backButton: true });
    return;
  }
  if (data === 'opt:think') {
    optionsMessages.set(chatId, msgId);
    sendVariantMenu(chatId, profileId, msgId, { backButton: true });
    return;
  }
  if (data === 'opt:account') {
    optionsMessages.set(chatId, msgId);
    sendAccountMenu(chatId, profileId, msgId, { backButton: true });
    return;
  }
  if (data === 'opt:agent') {
    optionsMessages.set(chatId, msgId);
    sendAgentMenu(chatId, profileId, msgId, { backButton: true });
    return;
  }
  if (data === 'opt:dir') {
    optionsMessages.set(chatId, msgId);
    sendDirectoryMenu(chatId, profileId, msgId, { backButton: true });
    return;
  }
  if (data === 'opt:logs') {
    optionsMessages.set(chatId, msgId);
    sendLogsMenu(chatId, profileId, msgId, { backButton: true });
    return;
  }
  if (data === 'opt:back') {
    sendOptionsMenu(chatId, profileId, msgId);
    return;
  }

  // --- Selections ---
  if (data.startsWith('cd:')) {
    const target = data.slice(3);
    const cwd = currentDir(profileId);
    setProfileValue(profileId, 'dir', target === '..' ? path.resolve(cwd, '..') : path.join(cwd, target));
    // Dir picker stays open for navigation
    sendDirectoryMenu(chatId, profileId, msgId, { backButton: isFromOptions });
    return;
  }

  if (data.startsWith('model:')) {
    setProfileValue(profileId, 'model', data.slice(6));
    // Reset variant when model changes (different models support different variants)
    setProfileValue(profileId, 'variant', null);
    if (isFromOptions) { sendOptionsMenu(chatId, profileId, msgId); return; }
    sendModelMenu(chatId, profileId, msgId);
    return;
  }

  if (data.startsWith('variant:')) {
    const val = data.slice(8);
    if (val === 'none') {
      setProfileValue(profileId, 'variant', null);
    } else {
      setProfileValue(profileId, 'variant', val);
    }
    if (isFromOptions) { sendOptionsMenu(chatId, profileId, msgId); return; }
    sendVariantMenu(chatId, profileId, msgId);
    return;
  }

  if (data.startsWith('acc:')) {
    setProfileValue(profileId, 'account', data.slice(4));
    if (isFromOptions) { sendOptionsMenu(chatId, profileId, msgId); return; }
    sendAccountMenu(chatId, profileId, msgId);
    return;
  }

  if (data.startsWith('agent:')) {
    setProfileValue(profileId, 'agent', data.slice(6));
    if (isFromOptions) { sendOptionsMenu(chatId, profileId, msgId); return; }
    sendAgentMenu(chatId, profileId, msgId);
    return;
  }

  if (data.startsWith('log:')) {
    const key = data.slice(4);
    const logs = currentLogs(profileId);
    if (key === 'thinking') setLogPreference(profileId, 'thinking', !logs.thinking);
    if (key === 'toolCalls') setLogPreference(profileId, 'toolCalls', !logs.toolCalls);
    if (key === 'skills') setLogPreference(profileId, 'skills', !logs.skills);
    sendLogsMenu(chatId, profileId, msgId, { backButton: isFromOptions });
    return;
  }

  if (data.startsWith('cmd:')) {
    const cmdName = data.slice(4);
    const profile = ensureProfile(profileId);
    if (cmdName === '_clear') {
      delete profile.pendingCommand;
      persistProfiles();
      send(chatId, 'Pending command cleared.');
    } else {
      profile.pendingCommand = cmdName;
      persistProfiles();
      send(chatId, `Command \`/${cmdName}\` selected.\nSend your message — it will run as args for \`/${cmdName}\`.`, { parse_mode: 'Markdown' });
    }
    return;
  }
});

// ---------------------------------------------------------------------------
// Run task helper
// ---------------------------------------------------------------------------
function executeTask(chatId, profileId, taskText, taskCommand = null) {
  const account = currentAccount(profileId);
  let model = currentModel(profileId);

  if (model === 'default') {
    model = config.defaultModel;
  }

  // Embed copilot account into model string
  if (account && account !== 'default' && model && model.startsWith('github-copilot/')) {
    model = `${account}/${model.split('/')[1]}`;
  }

  const variant = currentVariant(profileId);
  const agent = currentAgent(profileId);
  const logs = currentLogs(profileId);

  const options = {
    cwd: currentDir(profileId),
    model,
    sessionId: currentSession(profileId),
    variant,
    agent: agent !== 'build' ? agent : null,
    command: taskCommand,
    logPrefs: logs,
    onSession: (sessionId) => {
      setProfileValue(profileId, 'sessionId', sessionId);
      log('INFO', `Session ${chatId}: ${sessionId}`);
    },
  };

  const cmdLabel = taskCommand ? ` (/${taskCommand})` : '';
  log('INFO', `Run${cmdLabel}: ${taskText} (model: ${model || 'default'}, variant: ${variant || 'off'}, agent: ${agent}, session: ${options.sessionId || 'new'})`);

  const started = runTask(chatId, taskText, options);
  if (!started) {
    send(chatId, 'A task is already running. Use /stop first.');
    return;
  }

  sendWithKeyboard(chatId,
    `*Starting${cmdLabel}*\n\`${taskText}\`\n\n` +
    `Model: \`${model || 'default'}\`\n` +
    `Think: \`${variant || 'off'}\`\n` +
    `Agent: \`${agent}\`\n` +
    `Logs: \`${formatLogsSummary(logs)}\`\n` +
    `Session: \`${options.sessionId || 'new'}\``,
    { parse_mode: 'Markdown' }
  );
}

// ---------------------------------------------------------------------------
// Extracted command logic (shared by /commands and keyboard shortcuts)
// ---------------------------------------------------------------------------
function handleNew(chatId, profileId) {
  if (getTask(chatId)) {
    send(chatId, 'A task is running. Use /stop first, then /new.');
    return;
  }
  const previous = currentSession(profileId);
  setProfileValue(profileId, 'sessionId', null);
  send(chatId, `Session reset.${previous ? `\nOld: \`${previous}\`` : ''}`, { parse_mode: 'Markdown' });
}

function handleStatus(chatId, profileId) {
  const task = getTask(chatId);
  if (!task) {
    send(chatId, 'No active task.');
    return;
  }
  const elapsed = formatDuration(Date.now() - task.startTime);
  const phase = task.phase || 'running';
  send(chatId, `${phase} (${elapsed}): ${task.taskText}\nSession: ${task.sessionId || currentSession(profileId) || 'pending'}`);
}

function handleStop(chatId) {
  if (stopTask(chatId)) {
    send(chatId, 'Task stopped.');
  } else {
    send(chatId, 'No active task to stop.');
  }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------
bot.onText(/\/start(?:\s|$)/, (msg) => {
  if (!isAllowed(msg)) return;
  const profileId = profileIdFromMessage(msg);
  ensureProfile(profileId);
  sendWithKeyboard(msg.chat.id,
    '*OpenCode Bot*\n\n' +
    'Send any message to run a task.\n' +
    'Tap *Settings* to adjust options.\n\n' +
    '*Commands:*\n' +
    '/run `<task>` - run task (or just type it)\n' +
    '/new - start fresh session\n' +
    '/status - check task\n' +
    '/stop - kill task\n' +
    '/options - settings panel\n\n' +
    `Model: \`${currentModel(profileId)}\`\n` +
    `Think: \`${currentVariant(profileId) || 'off'}\`\n` +
    `Agent: \`${currentAgent(profileId)}\`\n` +
    `Logs: \`${formatLogsSummary(currentLogs(profileId))}\`\n` +
    `Session: \`${currentSession(profileId) || 'new'}\``,
    { parse_mode: 'Markdown' }
  );
});

bot.onText(/\/options(?:\s|$)/, (msg) => {
  if (!isAllowed(msg)) return;
  const profileId = profileIdFromMessage(msg);
  ensureProfile(profileId);
  sendOptionsMenu(msg.chat.id, profileId);
});

bot.onText(/\/model(?:\s|$)/, (msg) => {
  if (!isAllowed(msg)) return;
  const profileId = profileIdFromMessage(msg);
  ensureProfile(profileId);
  sendModelMenu(msg.chat.id, profileId);
});

bot.onText(/\/think(?:\s|$)/, (msg) => {
  if (!isAllowed(msg)) return;
  const profileId = profileIdFromMessage(msg);
  ensureProfile(profileId);
  sendVariantMenu(msg.chat.id, profileId);
});

bot.onText(/\/account(?:\s|$)/, (msg) => {
  if (!isAllowed(msg)) return;
  const profileId = profileIdFromMessage(msg);
  ensureProfile(profileId);
  sendAccountMenu(msg.chat.id, profileId);
});

bot.onText(/\/agent(?:\s|$)/, (msg) => {
  if (!isAllowed(msg)) return;
  const profileId = profileIdFromMessage(msg);
  ensureProfile(profileId);
  sendAgentMenu(msg.chat.id, profileId);
});

bot.onText(/\/dir(?:\s+(.+))?/, (msg, match) => {
  if (!isAllowed(msg)) return;
  const profileId = profileIdFromMessage(msg);
  ensureProfile(profileId);
  if (match[1]) {
    const targetDir = match[1].trim();
    if (fs.existsSync(targetDir) && fs.statSync(targetDir).isDirectory()) {
      setProfileValue(profileId, 'dir', targetDir);
      send(msg.chat.id, `Jumped to: ${targetDir}`);
    } else {
      send(msg.chat.id, 'Directory does not exist.');
    }
  } else {
    sendDirectoryMenu(msg.chat.id, profileId);
  }
});

bot.onText(/\/run\s+(.+)/, (msg, match) => {
  if (!isAllowed(msg)) return;
  const profileId = profileIdFromMessage(msg);
  ensureProfile(profileId);
  executeTask(msg.chat.id, profileId, match[1].trim());
});

bot.onText(/\/new(?:\s|$)/, (msg) => {
  if (!isAllowed(msg)) return;
  const profileId = profileIdFromMessage(msg);
  ensureProfile(profileId);
  handleNew(msg.chat.id, profileId);
});

bot.onText(/\/status(?:\s|$)/, (msg) => {
  if (!isAllowed(msg)) return;
  const profileId = profileIdFromMessage(msg);
  ensureProfile(profileId);
  handleStatus(msg.chat.id, profileId);
});

bot.onText(/\/stop(?:\s|$)/, (msg) => {
  if (!isAllowed(msg)) return;
  handleStop(msg.chat.id);
});

bot.onText(/\/log(?:\s|$)/, (msg) => {
  if (!isAllowed(msg)) return;
  send(msg.chat.id, getRecentLogs());
});

// ---------------------------------------------------------------------------
// Reply keyboard shortcuts + plain text as task
// ---------------------------------------------------------------------------
const KEYBOARD_SHORTCUTS = {
  'Settings': (msg) => {
    const profileId = profileIdFromMessage(msg);
    ensureProfile(profileId);
    sendOptionsMenu(msg.chat.id, profileId);
  },
  'Commands': (msg) => {
    const profileId = profileIdFromMessage(msg);
    ensureProfile(profileId);
    sendCommandsMenu(msg.chat.id, profileId);
  },
  'New Session': (msg) => {
    const profileId = profileIdFromMessage(msg);
    ensureProfile(profileId);
    handleNew(msg.chat.id, profileId);
  },
  'Status': (msg) => {
    const profileId = profileIdFromMessage(msg);
    ensureProfile(profileId);
    handleStatus(msg.chat.id, profileId);
  },
  'Stop Task': (msg) => handleStop(msg.chat.id),
};

bot.on('message', (msg) => {
  if (!msg.text) return;
  if (msg.text.startsWith('/')) return;
  if (!isAllowed(msg)) {
    log('WARN', `Denied chat ${msg.chat.id}`);
    return;
  }

  const shortcut = KEYBOARD_SHORTCUTS[msg.text.trim()];
  if (shortcut) {
    shortcut(msg);
    return;
  }

  const profileId = profileIdFromMessage(msg);
  ensureProfile(profileId);

  // Consume pending command if set
  const profile = profiles[profileId];
  const pendingCmd = profile?.pendingCommand || null;
  if (pendingCmd) {
    delete profile.pendingCommand;
    persistProfiles();
    executeTask(msg.chat.id, profileId, msg.text.trim(), pendingCmd);
    return;
  }

  executeTask(msg.chat.id, profileId, msg.text.trim());
});

module.exports = {};
