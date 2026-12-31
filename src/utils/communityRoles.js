const { PermissionsBitField } = require('discord.js');

// Newly introduced Discord permissions must be reviewed before becoming self-assignable.
const COMMUNITY_PERMISSIONS = PermissionsBitField.resolve([
  'ViewChannel', 'ReadMessageHistory', 'SendMessages', 'AddReactions', 'EmbedLinks', 'AttachFiles',
  'UseExternalEmojis', 'UseExternalStickers', 'SendPolls', 'SendVoiceMessages', 'SendTTSMessages',
  'CreatePublicThreads', 'CreatePrivateThreads', 'SendMessagesInThreads', 'UseApplicationCommands',
  'Connect', 'Speak', 'Stream', 'UseVAD', 'RequestToSpeak', 'UseSoundboard', 'UseExternalSounds',
  'UseEmbeddedActivities', 'UseExternalApps', 'CreateInstantInvite', 'ChangeNickname',
]);

function isCommunityRole(guild, role, { cosmetic = false } = {}) {
  // Discord's editable check includes the bot's Manage Roles permission and highest role.
  if (!role || role.id === guild.id || role.managed || !role.editable) return false;
  if ((role.permissions.bitfield & ~COMMUNITY_PERMISSIONS) !== 0n) return false;

  // Older color roles inherited @everyone's permissions at creation.
  if (cosmetic && !guild.roles.everyone.permissions.has(role.permissions, false)) return false;

  for (const channel of guild.channels.cache.values()) {
    const overwrite = channel.permissionOverwrites?.cache.get(role.id);
    if (!overwrite) continue;
    if (cosmetic && (overwrite.allow.bitfield || overwrite.deny.bitfield)) return false;
    if ((overwrite.allow.bitfield & ~COMMUNITY_PERMISSIONS) !== 0n) return false;
  }
  return true;
}

module.exports = { isCommunityRole };
