const { ChannelType, PermissionFlagsBits, PermissionsBitField } = require('discord.js');
const { fakeChannel, fakeGuild } = require('./mocks');

function reportContext({ messages = [], issues = [], channelId = 'c1', reporterId = 'u1', guildId = 'g1' } = {}) {
  const channel = {
    ...fakeChannel({ id: channelId, messages: messages.map(m => ({ channelId, ...m })) }),
    guildId,
    type: ChannelType.GuildText,
    viewable: true,
    permissionsFor: () => new PermissionsBitField([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]),
  };
  const guild = { ...fakeGuild({ channels: [channel] }), id: guildId, roles: { everyone: { id: guildId } } };
  const firestore = {
    searchOpenIssuesForAgent: async () => issues.map(issue => ({ guildId, channelId, status: 'open', ...issue })),
  };
  return { guild, channel, channelId, reporterId, firestore };
}

module.exports = { reportContext };
