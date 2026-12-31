const { SlashCommandBuilder, PermissionFlagsBits, ChannelType } = require('discord.js');
const { setChannelLocked } = require('../services/channelLock');

const commandData = new SlashCommandBuilder()
  .setName('lock')
  .setDescription('Lock a channel — prevents members from sending messages')
  .addChannelOption(opt =>
    opt.setName('channel')
      .setDescription('Channel to lock (default: current channel)')
      .addChannelTypes(ChannelType.GuildText)
      .setRequired(false))
  .addStringOption(opt =>
    opt.setName('reason')
      .setDescription('Reason for locking')
      .setRequired(false))
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels);

function execute(interaction) {
  return setChannelLocked(interaction, true);
}

module.exports = { data: commandData, execute };
