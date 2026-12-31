const { SlashCommandBuilder, EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const { logAppliedAction, reasonField, notifyUser } = require('../services/moderation');

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const DURATIONS = {
  '60s': { name: '60 seconds', ms: MINUTE },
  '5m': { name: '5 minutes', ms: 5 * MINUTE },
  '10m': { name: '10 minutes', ms: 10 * MINUTE },
  '30m': { name: '30 minutes', ms: 30 * MINUTE },
  '1h': { name: '1 hour', ms: HOUR },
  '6h': { name: '6 hours', ms: 6 * HOUR },
  '12h': { name: '12 hours', ms: 12 * HOUR },
  '1d': { name: '1 day', ms: DAY },
  '3d': { name: '3 days', ms: 3 * DAY },
  '7d': { name: '7 days', ms: 7 * DAY },
  '14d': { name: '14 days', ms: 14 * DAY },
  '28d': { name: '28 days', ms: 28 * DAY },
};

const commandData = new SlashCommandBuilder()
  .setName('mute')
  .setDescription('Mute a user for a set time (Discord timeout)')
  .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
  .addUserOption(opt => opt.setName('user').setDescription('User to mute').setRequired(true))
  .addStringOption(opt =>
    opt.setName('duration').setDescription('How long').setRequired(true)
      .addChoices(...Object.entries(DURATIONS).map(([value, { name }]) => ({ name, value }))))
  .addStringOption(opt => opt.setName('reason').setDescription('Reason for mute').setRequired(false));

// Reusable Discord-timeout path (also used by the scam scanner). Returns false
// without calling timeout when the member is missing or not moderatable.
async function applyTimeout(member, durationMs, reason) {
  if (!member || !member.moderatable) return false;
  await member.timeout(durationMs, reason);
  return true;
}

async function execute(interaction) {
  await interaction.deferReply();
  const target = interaction.options.getUser('user');
  const durationKey = interaction.options.getString('duration');
  const reason = interaction.options.getString('reason') || 'No reason provided';
  const durationMs = DURATIONS[durationKey]?.ms;
  if (!durationMs) return interaction.editReply('Invalid mute duration.');

  const member = await interaction.guild.members.fetch(target.id).catch(() => null);
  if (!member) return interaction.editReply('Could not find that member in the server.');
  if (!member.moderatable) return interaction.editReply('I cannot mute this user. They may have higher permissions than me.');

  try {
    await applyTimeout(member, durationMs, reason);
  } catch (err) {
    console.error('Failed to mute:', err);
    return interaction.editReply('Failed to mute this user. Please check bot permissions and try again.');
  }

  await logAppliedAction(interaction, { type: 'mute', target, reason, duration: durationKey });

  const embed = new EmbedBuilder()
    .setTitle('🔇 User Muted')
    .setColor(0xe67e22)
    .addFields(
      { name: 'User', value: `${target} (${target.username})`, inline: true },
      { name: 'Duration', value: durationKey, inline: true },
      { name: 'Moderator', value: `${interaction.user}`, inline: true },
      reasonField(reason),
    )
    .setTimestamp();

  await notifyUser(target, `🔇 You have been muted in ${interaction.guild.name}`, 0xe67e22,
    { name: 'Duration', value: durationKey }, reasonField(reason));

  await interaction.editReply({ embeds: [embed] });
}

module.exports = { data: commandData, requiresFirebase: true, execute, applyTimeout };
