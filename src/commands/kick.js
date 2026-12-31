const { SlashCommandBuilder, EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const { logAppliedAction, reasonField, notifyUser } = require('../services/moderation');

const commandData = new SlashCommandBuilder()
  .setName('kick')
  .setDescription('Kick a user from the server')
  .setDefaultMemberPermissions(PermissionFlagsBits.KickMembers)
  .addUserOption(opt => opt.setName('user').setDescription('User to kick').setRequired(true))
  .addStringOption(opt => opt.setName('reason').setDescription('Reason for kick').setRequired(false));

async function execute(interaction) {
  await interaction.deferReply();
  const target = interaction.options.getUser('user');
  const reason = interaction.options.getString('reason') || 'No reason provided';

  const member = await interaction.guild.members.fetch(target.id).catch(() => null);
  if (!member) {
    return interaction.editReply('Could not find that member in the server.');
  }

  if (!member.kickable) {
    return interaction.editReply('I cannot kick this user. They may have higher permissions than me.');
  }

  await notifyUser(target, `👢 You have been kicked from ${interaction.guild.name}`, 0xe74c3c, reasonField(reason));

  try {
    await member.kick(reason);
  } catch (err) {
    console.error('Failed to kick:', err);
    return interaction.editReply('Failed to kick this user. Please check bot permissions and try again.');
  }

  await logAppliedAction(interaction, { type: 'kick', target, reason });

  const embed = new EmbedBuilder()
    .setTitle('👢 User Kicked')
    .setColor(0xe74c3c)
    .addFields(
      { name: 'User', value: `${target.username} (${target.id})`, inline: true },
      { name: 'Moderator', value: `${interaction.user}`, inline: true },
      reasonField(reason),
    )
    .setTimestamp();

  await interaction.editReply({ embeds: [embed] });
}

module.exports = { data: commandData, requiresFirebase: true, execute };
