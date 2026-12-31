const { ChannelType } = require('discord.js');
const { fakeChannel, fakeGuild } = require('./mocks');

function fakeStaffChannel({ name = 'eng-triage', guildId = 'guild1', id = 'chan1', ...overrides } = {}) {
  return {
    ...fakeChannel({ id, name }),
    type: ChannelType.GuildText,
    guildId,
    isThread: () => false,
    permissionsFor: () => ({ has: () => false }),
    ...overrides,
  };
}

function fakeStaffGuild({ channels = [], id = 'guild1' } = {}) {
  return { ...fakeGuild({ channels }), id, roles: { everyone: { id } } };
}

module.exports = { fakeStaffChannel, fakeStaffGuild };
