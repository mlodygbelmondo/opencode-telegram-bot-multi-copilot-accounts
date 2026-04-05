const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const REQUIRED = ['BOT_TOKEN', 'ALLOWED_CHAT_ID'];

for (const key of REQUIRED) {
  if (!process.env[key]) {
    console.error(`Missing required env var: ${key}`);
    console.error('Copy .env.example to .env and fill in your values.');
    process.exit(1);
  }
}

const config = Object.freeze({
  botToken: process.env.BOT_TOKEN,
  allowedChatId: String(process.env.ALLOWED_CHAT_ID),
  defaultModel: process.env.OPENCODE_MODEL || null,
});

module.exports = config;
