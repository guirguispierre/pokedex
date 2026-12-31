const { test } = require('node:test');
const assert = require('node:assert/strict');
const admin = require('firebase-admin');
const { MessageFlags } = require('discord.js');
const warn = require('../src/commands/warn');

function mockInfractions(t, collection) {
  const firestore = () => ({
    collection(name) {
      assert.equal(name, 'infractions');
      return collection;
    },
  });
  firestore.FieldValue = { serverTimestamp: () => 'now' };
  t.mock.getter(admin, 'firestore', () => firestore);
}

function onlyReply(method) {
  assert.equal(method.mock.callCount(), 1);
  return method.mock.calls[0].arguments[0];
}

function interactionFor(t, reason = 'spam') {
  const target = { id: 'u', username: 'user', send: t.mock.fn(async () => {}) };
  return {
    user: { id: 'm', username: 'mod' },
    guild: { id: 'g', name: 'server' },
    options: {
      getUser: () => target,
      getString: key => key === 'duration' ? '5m' : reason,
      getInteger: () => 2,
      getSubcommand: () => 'add',
    },
    deferReply: t.mock.fn(),
    editReply: t.mock.fn(),
    reply: t.mock.fn(),
  };
}

for (const [command, title, extra] of [
  ['ban', 'User Banned', { deleteDays: 2 }],
  ['kick', 'User Kicked', {}],
  ['mute', 'User Muted', { duration: '5m' }],
  ['unmute', 'User Unmuted', {}],
]) {
  test(`/${command} confirms the Discord action even if DMs and logging fail`, async t => {
    const interaction = interactionFor(t);
    const unavailable = async () => { throw new Error('unavailable'); };
    const add = t.mock.fn(unavailable);
    mockInfractions(t, { add });
    t.mock.method(console, 'error', () => {});
    interaction.options.getUser().send = unavailable;
    const action = t.mock.fn();
    const member = {
      kickable: true, bannable: true, moderatable: true, isCommunicationDisabled: () => true,
      kick: action, timeout: action,
    };
    interaction.guild.members = { fetch: async () => member, ban: action };

    await require(`../src/commands/${command}`).execute(interaction);

    assert.equal(action.mock.callCount(), 1);
    assert.equal(add.mock.callCount(), 1);
    assert.deepEqual(add.mock.calls[0].arguments[0], {
      type: command, userId: 'u', username: 'user', guildId: 'g', reason: 'spam',
      moderatorId: 'm', moderatorName: 'mod', createdAt: 'now', ...extra,
    });
    assert.ok(onlyReply(interaction.editReply).embeds[0].data.title.endsWith(title));
  });
}

test('/warn add requires a successful write before notifying the member', async t => {
  const interaction = interactionFor(t);
  mockInfractions(t, { add: async () => { throw new Error('write failed'); } });
  await assert.rejects(warn.execute(interaction), /write failed/);
  assert.equal(interaction.options.getUser().send.mock.callCount(), 0);
  assert.equal(interaction.editReply.mock.callCount(), 0);
});

test('/warn add stores the full reason and confirms a saved warning if its count fails', async t => {
  const reason = 'a'.repeat(1200);
  const interaction = interactionFor(t, reason);
  const add = t.mock.fn(async () => ({ id: 'saved' }));
  t.mock.method(console, 'error', () => {});
  mockInfractions(t, {
    add, where() { return this; }, count() { return this; },
    async get() { throw new Error('count failed'); },
  });

  await warn.execute(interaction);

  assert.equal(add.mock.calls[0].arguments[0].reason, reason);
  const { fields } = onlyReply(interaction.editReply).embeds[0].toJSON();
  assert.equal(fields.find(f => f.name === 'Reason').value.length, 1024);
  assert.match(fields.find(f => f.name === 'Warning ID').value, /saved/);
  assert.match(fields.find(f => f.name === 'Total Warnings').value, /Unavailable/);
  assert.equal(interaction.options.getUser().send.mock.callCount(), 1);
});

test('/warn add counts only warnings for this member in this server', async t => {
  const interaction = interactionFor(t);
  const filters = [];
  mockInfractions(t, {
    add: async () => ({ id: 'saved' }),
    where(...args) { filters.push(args); return this; },
    count: () => ({ get: async () => ({ data: () => ({ count: 4 }) }) }),
  });

  await warn.execute(interaction);

  assert.deepEqual(filters, [['guildId', '==', 'g'], ['userId', '==', 'u'], ['type', '==', 'warn']]);
  const { fields } = onlyReply(interaction.editReply).embeds[0].toJSON();
  assert.equal(fields.find(f => f.name === 'Total Warnings').value, '**4**');
});

for (const command of ['lock', 'unlock']) {
  test(`/${command} replies only once when the other channel rejects the notice`, async t => {
    const interaction = interactionFor(t);
    const edit = t.mock.fn();
    const send = t.mock.fn(async () => { throw new Error('no permission'); });
    t.mock.method(console, 'error', () => {});
    interaction.guild.roles = { everyone: 'everyone' };
    interaction.channel = { id: 'source' };
    interaction.options.getChannel = () => ({ id: 'other', permissionOverwrites: { edit }, send });

    await require(`../src/commands/${command}`).execute(interaction);

    assert.deepEqual(edit.mock.calls[0].arguments, ['everyone', { SendMessages: command === 'lock' ? false : null }]);
    assert.equal(send.mock.callCount(), 1);
    assert.ok(onlyReply(interaction.reply).embeds);
  });
}

test('/lock reports permission errors privately without posting a success notice', async t => {
  const interaction = interactionFor(t);
  t.mock.method(console, 'error', () => {});
  const edit = async () => { throw new Error('no permission'); };
  const channel = { id: 'other', permissionOverwrites: { edit }, send: t.mock.fn() };
  interaction.guild.roles = { everyone: 'everyone' };
  interaction.channel = { id: 'source' };
  interaction.options.getChannel = () => channel;

  await require('../src/commands/lock').execute(interaction);

  assert.equal(onlyReply(interaction.reply).flags, MessageFlags.Ephemeral);
  assert.equal(channel.send.mock.callCount(), 0);
});

test('/slowmode shows remaining seconds for delays over one hour', async t => {
  const interaction = interactionFor(t);
  interaction.options.getInteger = () => 3661;
  interaction.options.getChannel = () => ({ isTextBased: () => true, setRateLimitPerUser: t.mock.fn() });
  await require('../src/commands/slowmode').execute(interaction);
  assert.match(onlyReply(interaction.editReply).embeds[0].data.description, /1h 1m 1s/);
});
