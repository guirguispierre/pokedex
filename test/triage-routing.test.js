const { describe, test, before } = require('node:test');
const assert = require('node:assert/strict');
const { fakeStaffChannel, fakeStaffGuild } = require('./helpers/staffChannels');
const config = require('../src/config/config');
const { ChannelType, PermissionFlagsBits } = require('discord.js');
const { buildIssueEmbed, findTriageChannel, isTriageChannel, postDigest, postIssueEmbed } = require('../src/services/triage');
const { refreshTriageEmbedForIssue, resolveTriageChannel } = require('../src/services/addContext');
const { maybeMoveTriageEmbedAcrossChannels } = require('../src/services/contextEvaluator');
const firestore = require('../src/services/firestore');

describe('triage-routing', () => {
  before(async () => {
    delete process.env.POKEDEX_DISABLE_TRIAGE;
    config.setFirestoreService({ getAllConfigOverrides: async () => ({}) });
    await config.init();
  });

  test('poke_product target → eng-triage channel', () => {
    const eng = fakeStaffChannel({ id: 'e1', name: 'eng-triage' });
    const pok = fakeStaffChannel({ id: 'p1', name: 'pokedex-testing' });
    const guild = fakeStaffGuild({ channels: [eng, pok] });
    const out = findTriageChannel(guild, 'poke_product');
    assert.equal(out?.name, 'eng-triage');
  });

  test('pokedex_bot target → pokedex-testing channel', () => {
    const eng = fakeStaffChannel({ id: 'e1', name: 'eng-triage' });
    const pok = fakeStaffChannel({ id: 'p1', name: 'pokedex-testing' });
    const guild = fakeStaffGuild({ channels: [eng, pok] });
    const out = findTriageChannel(guild, 'pokedex_bot');
    assert.equal(out?.name, 'pokedex-testing');
  });

  test('falls back to eng-triage when pokedex-testing missing', () => {
    const eng = fakeStaffChannel({ id: 'e1', name: 'eng-triage' });
    const guild = fakeStaffGuild({ channels: [eng] });
    const out = findTriageChannel(guild, 'pokedex_bot');
    assert.equal(out?.name, 'eng-triage');
  });

  test('no target defaults to poke_product behavior', () => {
    const eng = fakeStaffChannel({ id: 'e1', name: 'eng-triage' });
    const guild = fakeStaffGuild({ channels: [eng] });
    const out = findTriageChannel(guild);
    assert.equal(out?.name, 'eng-triage');
  });

  test('issue embed footer shows #number when present', () => {
    const embed = buildIssueEmbed({ summary: 's', priority: 'low', category: 'bug', reporterName: 'a', reasoning: 'r', number: 42 }, 'doc123');
    assert.match(embed.toJSON().footer.text, /#42/);
  });
  test('issue embed footer falls back to issue id without a number', () => {
    const embed = buildIssueEmbed({ summary: 's', priority: 'low', category: 'bug', reporterName: 'a', reasoning: 'r' }, 'doc123');
    assert.match(embed.toJSON().footer.text, /doc123/);
  });
});

test('only an unambiguous guild text channel hidden from everyone is eligible', () => {
  const eng = fakeStaffChannel();
  const guild = fakeStaffGuild({ channels: [eng] });
  eng.permissionsFor = role => {
    assert.equal(role, guild.roles.everyone);
    return { has: permission => permission !== PermissionFlagsBits.ViewChannel };
  };
  assert.equal(findTriageChannel(guild), eng);
  assert.equal(isTriageChannel(guild, eng.id), true);
  for (const overrides of [
    { type: ChannelType.DM },
    { type: ChannelType.PublicThread },
    { type: ChannelType.PrivateThread },
    { guildId: 'other' },
    { permissionsFor: () => ({ has: () => true }) },
    { permissionsFor: () => null },
    { permissionsFor: () => { throw new Error('Unavailable'); } },
  ]) {
    const channel = fakeStaffChannel(overrides);
    assert.equal(findTriageChannel(fakeStaffGuild({ channels: [channel] })), null);
  }
  const duplicate = fakeStaffChannel({ id: 'other' });
  const ambiguous = fakeStaffGuild({ channels: [eng, duplicate] });
  assert.equal(findTriageChannel(ambiguous), null);
  assert.equal(isTriageChannel(ambiguous, eng.id), false);
  assert.equal(findTriageChannel({ ...guild, roles: {} }), null);
});

test('self reports can use private engineering when the self channel is public', () => {
  const eng = fakeStaffChannel();
  const self = fakeStaffChannel({ id: 'self', name: 'pokedex-testing', permissionsFor: () => ({ has: () => true }) });
  const guild = fakeStaffGuild({ channels: [self, eng] });
  assert.equal(findTriageChannel(guild, 'pokedex_bot'), eng);
  assert.equal(isTriageChannel(guild, self.id), false);
  self.permissionsFor = eng.permissionsFor;
  assert.equal(findTriageChannel(guild, 'pokedex_bot'), self);
  assert.equal(resolveTriageChannel(guild, { target: 'pokedex_bot', triageChannelId: eng.id }), eng);
  assert.equal(resolveTriageChannel(guild, { target: 'poke_product', triageChannelId: self.id }), null);
});

test('unconfigured or public destinations receive no posts, edits or digests', async t => {
  t.mock.method(console, 'warn', () => {});
  const send = t.mock.fn();
  const fetch = t.mock.fn();
  const read = t.mock.method(firestore, 'getIssuesSince', async () => []);
  for (const overrides of [
    { name: 'other-private' },
    { permissionsFor: () => ({ has: () => true }) },
  ]) {
    const channel = fakeStaffChannel({ send, messages: { fetch }, ...overrides });
    const guild = fakeStaffGuild({ channels: [channel] });
    const issue = { triageMessageId: 'message', triageChannelId: channel.id };
    assert.equal(await postIssueEmbed(guild, issue, 'ticket'), null);
    assert.equal(await refreshTriageEmbedForIssue(guild, issue, 'ticket'), false);
    await postDigest(guild);
  }
  for (const method of [send, fetch, read]) assert.equal(method.mock.callCount(), 0);
});

test('visibility is checked again after a Discord fetch, including edits to moved tickets', async t => {
  const edit = t.mock.fn();
  const eng = fakeStaffChannel();
  const self = fakeStaffChannel({ id: 'self', name: 'pokedex-testing', send: async () => ({ id: 'moved' }) });
  const guild = fakeStaffGuild({ channels: [eng, self] });
  const issue = { triageMessageId: 'message', triageChannelId: eng.id };
  eng.messages.fetch = async () => {
    eng.permissionsFor = () => ({ has: () => true });
    return { edit };
  };
  t.mock.method(firestore, 'updateIssueFields', async () => {});
  assert.equal(await refreshTriageEmbedForIssue(guild, issue, 'ticket'), false);
  eng.permissionsFor = self.permissionsFor;
  const moved = await maybeMoveTriageEmbedAcrossChannels(guild, issue, { target: 'pokedex_bot' }, 'ticket');
  assert.equal(moved.triageChannelId, self.id);
  assert.equal(edit.mock.callCount(), 0);
});

test('digests omit other guilds and recheck permissions after loading issues', async t => {
  const send = t.mock.fn();
  const eng = fakeStaffChannel({ send });
  const guild = fakeStaffGuild({ channels: [eng] });
  const issue = { guildId: guild.id, summary: 'local report', priority: 'high', category: 'bug' };
  const read = t.mock.method(firestore, 'getIssuesSince', async () => [
    issue, { ...issue, guildId: 'another', summary: 'unrelated' },
  ]);
  await postDigest(guild);
  const result = send.mock.calls[0].arguments[0].embeds[0].toJSON();
  assert.match(result.fields[0].value, /local report/);
  assert.doesNotMatch(result.fields[0].value, /unrelated/);
  read.mock.mockImplementation(async () => {
    eng.permissionsFor = () => ({ has: () => true });
    return [issue];
  });
  await postDigest(guild);
  assert.equal(send.mock.callCount(), 1);
  assert.equal(await postIssueEmbed(guild, { ...issue, guildId: 'another' }, 'ticket'), null);
});
