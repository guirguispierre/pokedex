// Discord pages backwards from the newest message. Consumers need chronological order.
async function fetchChannelMessages(channel, limit = Infinity) {
  const messages = [];
  let before;
  while (messages.length < limit) {
    const pageSize = Math.min(100, limit - messages.length);
    const page = await channel.messages.fetch({ limit: pageSize, ...(before && { before }) });
    messages.push(...page.values());
    if (page.size < pageSize) break;
    before = page.last().id;
  }
  return messages.sort((a, b) => a.createdTimestamp - b.createdTimestamp);
}

module.exports = { fetchChannelMessages };
