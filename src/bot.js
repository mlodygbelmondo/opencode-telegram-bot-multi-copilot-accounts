const TelegramBot = require('node-telegram-bot-api');
const config = require('./config');

const bot = new TelegramBot(config.botToken, { polling: true });

// --- Logging ring buffer (visible from phone via /log) ---
const LOG_MAX = 50;
const logBuffer = [];

function log(level, message) {
  const ts = new Date().toLocaleTimeString();
  const entry = `[${ts}] ${level}: ${message}`;
  console.log(entry);
  logBuffer.push(entry);
  if (logBuffer.length > LOG_MAX) logBuffer.shift();
}

function getRecentLogs(n = 20) {
  return logBuffer.slice(-n).join('\n') || 'No logs yet.';
}

// Surface polling errors instead of swallowing them silently.
// 409 Conflict = another bot instance is already running.
bot.on('polling_error', (err) => {
  const code = err?.response?.statusCode;
  if (code === 409) {
    log('FATAL', 'Another bot instance is already polling. Kill it first.');
  } else {
    log('ERROR', `Polling: ${err.code || err.message}`);
  }
});

function isAllowed(msg) {
  return String(msg.chat.id) === config.allowedChatId;
}

// Send a message, swallowing errors from rate limits or network blips.
function send(chatId, text, opts = {}) {
  if (text.length > 4096) {
    text = '(start truncated) ...\n' + text.slice(-4000);
  }
  return bot.sendMessage(chatId, text, opts).catch((err) => {
    log('ERROR', `Send failed: ${err.message}`);
  });
}

// Edit an existing message. Returns true on success, false on failure.
async function edit(chatId, messageId, text, opts = {}) {
  if (text.length > 4096) {
    text = '(start truncated) ...\n' + text.slice(-4000);
  }
  try {
    await bot.editMessageText(text, { chat_id: chatId, message_id: messageId, ...opts });
    return true;
  } catch (err) {
    if (err.message && err.message.includes('message is not modified')) return true;
    log('ERROR', `Edit failed: ${err.message}`);
    return false;
  }
}

// Send a startup ping so you know the bot is alive from your phone.
function notifyStartup() {
  log('INFO', 'Bot started');
  const ts = new Date().toLocaleTimeString();
  return send(config.allowedChatId, `Bot started (${ts})`);
}

module.exports = { bot, isAllowed, send, edit, notifyStartup, log, getRecentLogs };
