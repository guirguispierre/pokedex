const { SlashCommandBuilder, EmbedBuilder, PermissionFlagsBits, MessageFlags } = require('discord.js');
const { canManageMessages, denyStaffAction } = require('../utils/permissions');
const admin = require('firebase-admin');
const { mergeIssues } = require('../services/mergeIssues');

const commandData = new SlashCommandBuilder()
  .setName('merge')
  .setDescription('Merge multiple issues into one')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
  .addStringOption(opt =>
    opt.setName('target')
      .setDescription('Issue ID to keep (the primary issue)')
      .setRequired(true)
      .setAutocomplete(true))
  .addStringOption(opt =>
    opt.setName('sources')
      .setDescription('Issue IDs to merge in (comma-separated)')
      .setRequired(true)
      .setAutocomplete(true))
  .addStringOption(opt =>
    opt.setName('reason')
      .setDescription('Why these issues are being merged')
      .setRequired(false));

async function execute(interaction) {
  if (!canManageMessages(interaction)) return denyStaffAction(interaction);
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const targetId = interaction.options.getString('target').trim();
  const sourceIds = interaction.options.getString('sources')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  const reason = interaction.options.getString('reason') || 'Duplicate/related issues';

  const { error, target, sources, skipped } = await mergeIssues(admin.firestore(), {
    targetId, sourceIds, reason, user: interaction.user, guildId: interaction.guildId || interaction.guild?.id,
  });
  if (error) return interaction.editReply(error);

  const mergedReporters = new Set([target, ...sources].map(s => s.reporterName || 'unknown'));
  const mergedSummaries = sources
    .map(s => `\`${s.id}\` — ${(s.summary || s.text || 'No summary').slice(0, 100)}`)
    .join('\n');

  const embed = new EmbedBuilder()
    .setTitle('🔀 Issues Merged')
    .setColor(0x5865f2)
    .addFields(
      { name: 'Target Issue', value: `\`${targetId}\`\n${(target.summary || target.text || 'No summary').slice(0, 100)}`.slice(0, 1024) },
      { name: `Merged In (${sources.length})`, value: mergedSummaries.slice(0, 1024) },
      { name: 'Reason', value: reason.slice(0, 1024) },
      { name: 'Reporters Combined', value: [...mergedReporters].join(', ').slice(0, 1024), inline: true },
      { name: 'Merged By', value: interaction.user.username, inline: true },
    )
    .setTimestamp();

  if (skipped.length) {
    embed.addFields({ name: '⚠️ Skipped', value: skipped.map(id => `\`${id}\``).join(', ').slice(0, 1024) });
  }

  await interaction.editReply({ embeds: [embed] });
}

async function autocomplete(interaction) {
  if (!canManageMessages(interaction)) return interaction.respond([]);
  const focused = interaction.options.getFocused().toLowerCase();
  try {
    const db = admin.firestore();
    const snapshot = await db.collection('issues').orderBy('createdAt', 'desc').limit(50).get();
    const filtered = snapshot.docs
      .filter(doc => {
        const d = doc.data();
        if (d.initialProcessing || d.mergedInto || ['merged', 'deleted'].includes(d.status)) return false;
        return doc.id.toLowerCase().includes(focused) || (d.summary || '').toLowerCase().includes(focused);
      })
      .slice(0, 25)
      .map(doc => {
        const d = doc.data();
        return {
          name: `${doc.id.slice(0, 8)}… | ${(d.status || 'open').toUpperCase()} | ${(d.summary || 'Untitled').slice(0, 60)}`,
          value: doc.id,
        };
      });
    await interaction.respond(filtered);
  } catch {
    await interaction.respond([]);
  }
}

module.exports = { data: commandData, requiresFirebase: true, execute, autocomplete };
