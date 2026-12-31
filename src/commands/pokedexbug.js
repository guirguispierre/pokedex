const { SlashCommandBuilder } = require('discord.js');
const firestore = require('../services/firestore');
const triage = require('../services/triage');
const { hasOpenRouterConfig } = require('../config/featureGates');
const { getConfig } = require('../config/config');
const { collectAttachments, classifyReport, recordCapabilityGap } = require('../services/issueIntake');

const PRIORITY_CHOICES = [
  { name: 'Critical — data loss or security', value: 'critical' },
  { name: 'High — core feature broken', value: 'high' },
  { name: 'Medium — workaround exists', value: 'medium' },
  { name: 'Low — minor or cosmetic', value: 'low' },
];

const CATEGORY_CHOICES = [
  { name: 'Bug', value: 'bug' },
  { name: 'Performance', value: 'performance' },
  { name: 'Security', value: 'security' },
  { name: 'UX issue', value: 'ux_issue' },
  { name: 'Infrastructure', value: 'infrastructure' },
  { name: 'Other', value: 'other' },
];

const commandData = new SlashCommandBuilder()
  .setName('pokedexbug')
  .setDescription('Report a bug with Pokedex — sent to the engineering triage channel')
  .addStringOption(opt =>
    opt.setName('title')
      .setDescription('Short summary of the bug (1-2 sentences)')
      .setRequired(true)
      .setMaxLength(200))
  .addStringOption(opt =>
    opt.setName('description')
      .setDescription('What happened, what you expected, steps to reproduce')
      .setRequired(true)
      .setMaxLength(2000))
  .addStringOption(opt =>
    opt.setName('priority')
      .setDescription('Severity — defaults to medium')
      .setRequired(false)
      .addChoices(...PRIORITY_CHOICES))
  .addStringOption(opt =>
    opt.setName('category')
      .setDescription('Category — defaults to bug')
      .setRequired(false)
      .addChoices(...CATEGORY_CHOICES))
  .addAttachmentOption(opt =>
    opt.setName('screenshot')
      .setDescription('Optional screenshot of the issue')
      .setRequired(false));

async function execute(interaction) {
  await interaction.deferReply({ ephemeral: true });

  const title = interaction.options.getString('title').trim();
  const description = interaction.options.getString('description').trim();
  const priority = interaction.options.getString('priority') || 'medium';
  const category = interaction.options.getString('category') || 'bug';
  const screenshot = interaction.options.getAttachment('screenshot');

  const attachments = collectAttachments(screenshot ? [screenshot] : []);
  const reporter = { reporterId: interaction.user.id, reporterName: interaction.user.username };
  let classification;
  if (getConfig('agent_enabled') !== false && hasOpenRouterConfig()) {
    try {
      classification = await classifyReport(`${title}\n\n${description}`, attachments, {
        ...reporter,
        guild: interaction.guild,
        channelId: interaction.channelId,
      });
    } catch (err) {
      console.error('pokedexbug: agent triage failed, using user-provided values', err.message);
    }
  }

  // The reporter chooses priority and category. These reports always concern the bot.
  const issueData = {
    text: description,
    ...reporter,
    guildId: interaction.guildId,
    channelId: null,
    messageId: null,
    priority,
    category,
    summary: classification?.summary || title,
    reasoning: classification?.reasoning || 'Reported via /pokedexbug slash command',
    source: 'pokedexbug',
    attachments,
    target: 'pokedex_bot',
    evidence: classification?.evidence || null,
    agentMeta: classification?.agentMeta || null,
    lastEvaluatedAt: new Date().toISOString(),
  };

  let issueId;
  try {
    issueId = await firestore.saveIssue(issueData);
  } catch (err) {
    console.error('pokedexbug: failed to save issue', err);
    return interaction.editReply('Failed to save your bug report. Please try again in a moment.');
  }

  await recordCapabilityGap(classification?.capability_gap, issueId, interaction.guild);

  let sent;
  try {
    sent = await triage.postIssueEmbed(interaction.guild, issueData, issueId);
  } catch (err) {
    console.error('pokedexbug: failed to post triage embed', err);
  }

  const status = sent ? ' and sent to engineering triage' : '';
  await interaction.editReply(`Thanks — bug report saved as \`${issueId}\`${status}.`);
}

module.exports = { data: commandData, requiresFirebase: true, execute };
