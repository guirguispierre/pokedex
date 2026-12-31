const { ActionRowBuilder, ButtonBuilder, EmbedBuilder, MessageFlags } = require('discord.js');
const firestore = require('./firestore');
const { fetchChannelMessages } = require('../utils/channelMessages');
const { evaluateContext, buildConversationHistory } = require('./contextEvaluator');
const pipeline = require('./pipeline');

const ACTIONS = {
  ack: { label: '👀 Acknowledged', color: 0x3498db, status: 'acknowledged' },
  fix: { label: '✅ Fixed', color: 0x2ecc71, status: 'fixed' },
  wontfix: { label: "🚫 Won't Fix", color: 0x95a5a6, status: 'wontfix' },
  escalate: { label: '🔺 Escalated', color: 0xe74c3c, status: 'escalated' },
};

async function gatherContext(interaction, issueId) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const issue = await firestore.getIssueById(issueId);
  if (!issue?.threadId) return interaction.editReply('This issue has no linked thread.');

  const thread = await interaction.guild.channels.fetch(issue.threadId);
  if (!thread) return interaction.editReply('Could not find the linked thread.');

  const history = buildConversationHistory(await fetchChannelMessages(thread, 500), issue);
  const evaluation = await evaluateContext(issue, history, 'A developer needs more information on this issue.');
  if (evaluation.responseMode !== 'reply' || !evaluation.reply) {
    return interaction.editReply('No follow-up is needed right now.');
  }
  if (thread.archived) await thread.setArchived(false);
  await thread.send(evaluation.reply);
  await interaction.editReply('Sent follow-up in the forum post.');
}

async function handleTriageButton(interaction) {
  const match = /^(triage|fb)_([a-z]+)_(.+)$/.exec(interaction.customId);
  if (!match) return;
  const [, prefix, action, id] = match;
  const persisted = prefix === 'triage';
  const { message, user } = interaction;
  if (persisted && action === 'gather') return gatherContext(interaction, id);

  if (action === 'delete') {
    await interaction.deferUpdate();
    if (persisted) await firestore.updateIssueStatus(id, 'deleted', user.id);
    await message.delete();
    return;
  }

  const info = ACTIONS[action];
  if (!info) return;
  const embed = EmbedBuilder.from(message.embeds[0]).setColor(info.color);
  // Retain the original issue details when the transition history reaches Discord's field limit.
  const fields = embed.data.fields || [];
  if (fields.length >= 25) {
    const oldest = fields.findIndex(field => Object.values(ACTIONS).some(item => item.label === field.name));
    if (oldest !== -1) fields.splice(oldest, 1);
  }
  if (fields.length < 25) {
    embed.addFields({ name: info.label, value: `by ${user.username} — <t:${Math.floor(Date.now() / 1000)}:R>` });
  }

  if (persisted) {
    // Omitting components keeps the existing actions available for later status changes.
    await interaction.deferUpdate();
    await firestore.updateIssueStatus(id, info.status, user.id);
    await interaction.editReply({ embeds: [embed] });
  } else {
    // Legacy unsaved feedback themes only allow the selected action after a decision.
    const row = new ActionRowBuilder().addComponents(message.components[0].components.map(
      button => ButtonBuilder.from(button).setDisabled(button.customId !== interaction.customId),
    ));
    await interaction.update({ embeds: [embed], components: [row] });
  }
}

const pendingDecisions = new Set();

async function handleDuplicateButton(interaction) {
  const id = interaction.message.id;
  if (pendingDecisions.has(id)) {
    return interaction.reply({ content: 'This report is already being processed.', flags: MessageFlags.Ephemeral });
  }
  pendingDecisions.add(id);
  try {
    await applyDuplicateDecision(interaction);
  } finally {
    pendingDecisions.delete(id);
  }
}

async function applyDuplicateDecision(interaction) {
  const { customId, message } = interaction;
  const embed = EmbedBuilder.from(message.embeds[0]);
  if (customId.startsWith('dupe_confirm_')) {
    embed.setColor(0x2ecc71)
      .setTitle('✅ Duplicate Confirmed')
      .setDescription('Thanks! Your report has been added as additional context to the existing issue.');
    return interaction.update({ embeds: [embed], components: [] });
  }
  if (!customId.startsWith('dupe_new_')) return;

  await interaction.deferUpdate();
  const messageId = message.reference?.messageId || customId.slice('dupe_new_'.length);
  const original = await message.channel.messages.fetch(messageId).catch(() => null);
  if (!original) {
    return interaction.followUp({ content: 'Could not find the original report. Please submit it again.', flags: MessageFlags.Ephemeral });
  }
  const text = original.content.replace(/<@!?\d+>/g, '').trim();
  const issueId = await pipeline.processIssueForced(original, text);
  embed.setColor(0x3498db)
    .setTitle(issueId ? '🆕 New Issue Created' : 'Issue Already Filed')
    .setDescription(issueId ? 'Your report was saved as a separate issue.' : 'This message has already been filed.');
  await interaction.editReply({ embeds: [embed], components: [] });
}

module.exports = { handleTriageButton, handleDuplicateButton };
