const timers = require('node:timers/promises');
const STARTER_MSG_RETRIES = 3;
const STARTER_MSG_DELAY_MS = 2000;

async function getStarterMessage(thread) {
  for (let attempt = 0; attempt < STARTER_MSG_RETRIES; attempt++) {
    if (attempt > 0) await timers.setTimeout(STARTER_MSG_DELAY_MS);
    try {
      const starter = await thread.fetchStarterMessage();
      if (starter) return starter;
    } catch {
      // Discord may publish the thread before its first message is available.
    }
  }
  return null;
}

module.exports = { getStarterMessage };
