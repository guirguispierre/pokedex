const { reportingChannel } = require('./reportScope');

async function readChannel(args, ctx) {
  const channel = reportingChannel(ctx);
  if (!channel) return [];
  const limit = Math.max(1, Math.min(50, Math.trunc(Number(args?.limit)) || 20));
  let batch;
  try {
    batch = await channel.messages.fetch({ limit, ...(ctx.messageId && { before: ctx.messageId }) });
  } catch {
    return [];
  }

  const out = [];
  for (const message of batch.values()) {
    if (message.channelId !== channel.id || message.author?.id !== ctx.reporterId
        || message.author.bot || message.webhookId || message.system || message.id === ctx.messageId
        || ctx.excludedMessageIds?.includes(message.id)) continue;
    const attachments = message.attachments?.values() || [];
    out.push({
      content: String(message.content || '').slice(0, 500),
      createdAt: message.createdAt?.toISOString?.() || null,
      hasImage: Array.from(attachments).some(a => a.contentType?.startsWith('image/')),
    });
  }
  return out;
}

const schema = {
  type: 'function',
  function: {
    name: 'read_channel_context',
    description: 'Read recent messages by this reporter in the same publicly readable channel or thread.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: 'Max messages (1-50).', default: 20 },
      },
    },
  },
};

module.exports = { readChannel, schema };
