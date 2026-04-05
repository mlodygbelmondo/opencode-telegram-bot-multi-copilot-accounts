require('./config');
const { notifyStartup } = require('./bot');
const { stopAll } = require('./task-runner');
require('./commands');

console.log('OpenCode Telegram bot is running.');
notifyStartup();

process.on('SIGTERM', () => {
  stopAll();
  process.exit(0);
});

process.on('SIGINT', () => {
  stopAll();
  process.exit(0);
});
