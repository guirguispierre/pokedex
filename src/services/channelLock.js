const { EmbedBuilder, MessageFlags } = require('discord.js');

async function setChannelLocked(interaction, locked) {
  const channel = interaction.options.getChannel('channel') || interaction.channel;
  const { action, label, icon, color } = locked
    ? { action: 'lock', label: 'Locked', icon: '🔒', color: 0xff0000 }
    : { action: 'unlock', label: 'Unlocked', icon: '🔓', color: 0x00cc00 };
  const moderator = interaction.user.username;
  const reason = locked ? (interaction.options.getString('reason') || 'No reason provided').slice(0, 1024) : null;

  try {
    await channel.permissionOverwrites.edit(interaction.guild.roles.everyone, {
      SendMessages: locked ? false : null,
    });
  } catch (err) {
    console.error(`Failed to ${action} channel:`, err);
    return interaction.reply({
      content: `Failed to ${action} the channel. Make sure I have Manage Channels permission.`,
      flags: MessageFlags.Ephemeral,
    });
  }

  const embed = new EmbedBuilder()
    .setTitle(`${icon} Channel ${label}`)
    .setColor(color)
    .setDescription(`**${channel}** has been ${label.toLowerCase()}.`)
    .addFields({ name: `${label} By`, value: moderator, inline: true })
    .setTimestamp();
  if (reason) embed.addFields({ name: 'Reason', value: reason, inline: true });
  await interaction.reply({ embeds: [embed] });

  if (channel.id === interaction.channel.id) return;
  const notice = new EmbedBuilder()
    .setTitle(`${icon} This channel has been ${label.toLowerCase()}`)
    .setColor(color)
    .setDescription(`${label} by ${moderator}${reason ? `\n**Reason:** ${reason}` : ''}`)
    .setTimestamp();
  try {
    await channel.send({ embeds: [notice] });
  } catch (err) {
    console.error(`Failed to send ${action} notice to ${channel.id}:`, err);
  }
}

module.exports = { setChannelLocked };
