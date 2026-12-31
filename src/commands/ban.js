const { SlashCommandBuilder, EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const { logAppliedAction, reasonField, notifyUser } = require('../services/moderation');

const commandData = new SlashCommandBuilder()
  .setName('ban')
  .setDescription('Ban a user from the server')
  .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers)
  .addUserOption(opt => opt.setName('user').setDescription('User to ban').setRequired(true))
  .addStringOption(opt => opt.setName('reason').setDescription('Reason for ban').setRequired(false))
  .addIntegerOption(opt =>
    opt.setName('delete_days')
      .setDescription('Days of messages to delete (0-7)')
      .setRequired(false)
      .setMinValue(0)
      .setMaxValue(7));

async function execute(interaction) {
  await interaction.deferReply();
  const target = interaction.options.getUser('user');
  const reason = interaction.options.getString('reason') || 'No reason provided';
  const deleteDays = interaction.options.getInteger('delete_days') || 0;

  const member = await interaction.guild.members.fetch(target.id).catch(() => null);

  if (member && !member.bannable) {
    return interaction.editReply('I cannot ban this user. They may have higher permissions than me.');
  }

  await notifyUser(target, `🔨 You have been banned from ${interaction.guild.name}`, 0xff0000, reasonField(reason));

  try {
    await interaction.guild.members.ban(target.id, {
      reason,
      deleteMessageSeconds: deleteDays * 86400,
    });
  } catch (err) {
    console.error('Failed to ban:', err);
    return interaction.editReply('Failed to ban this user. Please check bot permissions and try again.');
  }

  await logAppliedAction(interaction, { type: 'ban', target, reason, deleteDays });

  const embed = new EmbedBuilder()
    .setTitle('🔨 User Banned')
    .setColor(0xff0000)
    .addFields(
      { name: 'User', value: `${target.username} (${target.id})`, inline: true },
      { name: 'Moderator', value: `${interaction.user}`, inline: true },
      reasonField(reason),
      { name: 'Messages Deleted', value: `${deleteDays} day(s)`, inline: true },
    )
    .setTimestamp();

  await interaction.editReply({ embeds: [embed] });
}

module.exports = { data: commandData, requiresFirebase: true, execute };
