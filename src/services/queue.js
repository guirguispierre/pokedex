const MAX_QUEUE_SIZE = 50;

const queue = [];
let processing = false;

function enqueue(message, fn) {
  if (queue.length >= MAX_QUEUE_SIZE) {
    return message.reply({
      content: 'The report queue is full. This report was not saved. Please try again in a few minutes.',
      allowedMentions: { parse: [], repliedUser: false },
    });
  }
  queue.push(fn);
  processNext();
}

async function processNext() {
  if (processing || queue.length === 0) return;
  processing = true;

  const fn = queue.shift();
  try {
    await fn();
  } catch (err) {
    console.error('Queue item failed:', err);
  }

  processing = false;
  processNext();
}

module.exports = { enqueue };