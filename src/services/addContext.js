const { buildIssueEmbed, findTriageChannel } = require('./triage');

const MAX_LEN = 1024;

function normalizeAdditionalContextText(input) {
  if (input == null) return null;
  const trimmed = String(input).trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > MAX_LEN) return `${trimmed.slice(0, MAX_LEN - 1)}…`;
  return trimmed;
}

function buildTriageRefreshPayload(issue, issueId, { field, color } = {}) {
  const embed = buildIssueEmbed(issue, issueId);
  if (color != null) embed.setColor(color);
  if (field) embed.addFields(field);
  return { embeds: [embed] };
}

function resolveTriageChannel(guild, issue) {
  if (issue.guildId && issue.guildId !== guild?.id) return null;
  return findTriageChannel(guild, issue.target, issue.triageChannelId);
}

async function refreshTriageEmbedForIssue(guild, issue, issueId, options) {
  if (!issue?.triageMessageId) return false;
  const channel = resolveTriageChannel(guild, issue);
  if (!channel) return false;
  try {
    const msg = await channel.messages.fetch(issue.triageMessageId);
    if (resolveTriageChannel(guild, issue)?.id !== channel.id) return false;
    await msg.edit(buildTriageRefreshPayload(issue, issueId, options));
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  MAX_LEN,
  normalizeAdditionalContextText,
  buildTriageRefreshPayload,
  refreshTriageEmbedForIssue,
  resolveTriageChannel,
};
