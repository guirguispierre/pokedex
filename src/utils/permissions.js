const { PermissionFlagsBits } = require('discord.js');
const { safeInteractionReply } = require('./safeInteractionReply');

function hasPermission(interaction, flag) {
  // Discord includes channel overrides in memberPermissions.
  const permissions = interaction.memberPermissions ?? interaction.member?.permissions;
  return Boolean(permissions?.has?.(flag));
}

function canManageMessages(interaction) {
  return hasPermission(interaction, PermissionFlagsBits.ManageMessages);
}

function canAddContext(interaction, issue) {
  if (canManageMessages(interaction)) return true;
  const { user, targetMessage } = interaction;
  if (!user?.id || user.id !== issue.reporterId) return false;
  return !targetMessage || targetMessage.author?.id === user.id;
}

function denyStaffAction(interaction) {
  return safeInteractionReply(interaction, 'You need **Manage Messages** permission to do that.');
}

module.exports = { hasPermission, canManageMessages, canAddContext, denyStaffAction };
