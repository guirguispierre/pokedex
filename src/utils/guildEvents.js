// All bot state belongs to one server. Select the guild before fetching partials
// or passing any Discord data to storage, commands, or external services.
function guildEvents(client, guildId) {
  if (!guildId) throw new Error('DISCORD_GUILD_ID is required');
  return (event, handler) => {
    client.on(event, (first, ...rest) => {
      let source = first;
      if (event === 'messageDeleteBulk') source = rest[0] ?? first.first();
      if (event === 'messageReactionAdd' || event === 'messageReactionRemove') source = first.message;
      if ((source?.guildId ?? source?.guild?.id) !== guildId) return;
      return handler(first, ...rest);
    });
  };
}

module.exports = { guildEvents };
