const { MessageFlags } = require('discord.js');
const firestore = require('./firestore');
const { canAddContext } = require('../utils/permissions');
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

async function addContext(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const reply = content => interaction.editReply({ content });
  const { channel, targetMessage, user } = interaction;
  const issue = channel?.isThread?.() ? await firestore.getIssueByThreadId(channel.id) : null;
  if (!issue) return reply('Use this inside a Pokedex issue thread.');
  if (!canAddContext(interaction, issue)) {
    return reply('Only the reporter or a moderator can add context. Reporters can only add their own messages.');
  }

  const text = normalizeAdditionalContextText(targetMessage ? targetMessage.content : interaction.options.getString('text'));
  if (!text) return reply(targetMessage ? 'That message has no text to add.' : 'Enter the details you want to add.');

  const author = targetMessage ? targetMessage.author : user;
  const updated = await firestore.appendAdditionalContext(issue.id, {
    text,
    authorId: author?.id || null,
    authorName: author?.username || null,
    ...(targetMessage && { sourceMessageId: targetMessage.id }),
  });
  if (!updated) return reply('Could not find the issue to update.');

  if (updated.triageMessageId && !await refreshTriageEmbedForIssue(interaction.guild, updated, updated.id)) {
    return reply('Saved your note to the report, but could not update the staff message.');
  }
  return reply('Saved your note to the report.');
}

module.exports = {
  addContext,
  MAX_LEN,
  normalizeAdditionalContextText,
  buildTriageRefreshPayload,
  refreshTriageEmbedForIssue,
  resolveTriageChannel,
};
