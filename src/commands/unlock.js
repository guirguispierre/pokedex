const { SlashCommandBuilder, PermissionFlagsBits, ChannelType } = require('discord.js');
const { setChannelLocked } = require('../services/channelLock');

const commandData = new SlashCommandBuilder()
  .setName('unlock')
  .setDescription('Unlock a channel — allows members to send messages again')
  .addChannelOption(opt =>
    opt.setName('channel')
      .setDescription('Channel to unlock (default: current channel)')
      .addChannelTypes(ChannelType.GuildText)
      .setRequired(false))
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels);

function execute(interaction) {
  return setChannelLocked(interaction, false);
}

module.exports = { data: commandData, execute };
