const { ChannelType, PermissionFlagsBits } = require('discord.js');

const { isPublicChannel } = require('../../utils/publicChannel');

// Use only the report's Discord context. Model arguments never select a guild, channel or user.
function reportingChannel(ctx) {
  const { guild, channelId, reporterId } = ctx || {};
  if (!guild?.id || !guild.roles?.everyone || !channelId || !reporterId) return null;
  if (ctx.excludeModeUserIds?.includes(reporterId)) return null;

  try {
    const channel = ctx.channel || guild.channels.cache.get(channelId);
    if (channel?.id !== channelId || channel.guildId !== guild.id || !channel.viewable) return null;
    if (channel.type === ChannelType.GuildForum || !isPublicChannel(channel, guild)) return null;
    const permissions = channel.permissionsFor(reporterId);
    if (!permissions?.has(PermissionFlagsBits.ViewChannel)
        || !permissions.has(PermissionFlagsBits.ReadMessageHistory)) return null;
    return channel;
  } catch {
    return null;
  }
}

function inReportingChannel(issue, channel, { local = false } = {}) {
  if (!channel || !issue?.id || issue.guildId !== channel.guildId || issue.status !== 'open'
      || issue.initialProcessing || issue.mergedInto) return false;
  if (issue.channelId === channel.id && (!issue.threadId || issue.threadId === channel.id)) return true;

  // Forum issues store the parent forum ID separately from their actual post.
  if (channel.type !== ChannelType.PublicThread || !issue.threadId || issue.channelId !== channel.parentId) return false;
  // The linked thread may have changed after a merge. Never forward another post's original summary.
  if (issue.threadId === channel.id && issue.messageId === channel.id) return true;
  // Only local similarity scoring may compare public sibling posts in the same forum.
  return local && channel.parent?.type === ChannelType.GuildForum
    && ['forum', 'feedback-triage', 'feedback-scrape'].includes(issue.source);
}

module.exports = { reportingChannel, inReportingChannel };
