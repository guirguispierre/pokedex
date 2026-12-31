const { ChannelType, PermissionFlagsBits } = require('discord.js');

const shareable = new Set([
  ChannelType.GuildText, ChannelType.GuildForum, ChannelType.GuildAnnouncement,
  ChannelType.PublicThread, ChannelType.AnnouncementThread,
]);

// Reposting and recipe imports must not broaden the audience of a restricted channel.
function isPublicChannel(channel, guild = channel?.guild) {
  if (!shareable.has(channel?.type) || channel.nsfw || channel.parent?.nsfw) return false;
  const everyone = guild?.roles?.everyone;
  if (!everyone || typeof channel.permissionsFor !== 'function') return false;
  const permissions = channel.permissionsFor(everyone);
  return Boolean(permissions?.has(PermissionFlagsBits.ViewChannel)
    && permissions.has(PermissionFlagsBits.ReadMessageHistory));
}

module.exports = { isPublicChannel };
