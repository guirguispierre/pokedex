const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ChannelType, MessageFlags, PermissionFlagsBits, PermissionsBitField } = require('discord.js');
const firestore = require('../src/services/firestore');
const issue = require('../src/commands/issue');

async function run(subcommand, options = {}, overrides = {}) {
  const replies = [];
  await issue.execute({
    user: { id: 'reporter' },
    guildId: 'guild',
    memberPermissions: new PermissionsBitField(PermissionFlagsBits.ManageMessages),
    options: {
      getSubcommand: () => subcommand,
      getString: name => options[name],
      getInteger: name => options[name],
      getUser: name => options[name],
    },
    deferReply: async options => assert.ok(options.ephemeral || options.flags === MessageFlags.Ephemeral),
    editReply: payload => replies.push(payload),
    followUp: payload => {
      assert.equal(payload.flags, MessageFlags.Ephemeral);
      replies.push(payload);
    },
    ...overrides,
  });
  return replies;
}

test('/issue list splits long results across private replies without dropping tickets', async t => {
  const issues = Array.from({ length: 25 }, (_, i) => ({
    id: String(i).padStart(20, '0'),
    summary: 'x'.repeat(80),
    priority: 'high',
    category: 'feature_request',
    assigneeName: 'moderator',
    guildId: '1'.repeat(19),
    channelId: '2'.repeat(19),
    messageId: '3'.repeat(19),
  }));
  const lookup = t.mock.method(firestore, 'getOpenIssues', async () => issues);
  const replies = await run('list', { filter: 'high', limit: 25 });
  assert.deepEqual(lookup.mock.calls[0].arguments, [25, 'high']);
  assert.equal(replies.length, 2);
  const fields = replies.flatMap(({ embeds: [embed] }) => {
    assert.ok(embed.length <= 6000);
    return embed.toJSON().fields;
  });
  assert.deepEqual(fields.map(field => field.value.split('`')[1]), issues.map(item => item.id));
});

test('/issue search preserves the full query for lookup while bounding both reply formats', async t => {
  const query = 'x'.repeat(4000);
  const search = t.mock.method(firestore, 'searchIssues', async () => []);
  const [empty] = await run('search', { query });
  assert.ok(empty.length <= 2000);
  assert.equal(search.mock.calls[0].arguments[0], query);

  search.mock.mockImplementation(async () => [{ id: 'issue', category: 'y'.repeat(2000) }]);
  const [result] = await run('search', { query });
  const { title, fields } = result.embeds[0].toJSON();
  assert.ok(title.length <= 256);
  assert.equal(fields[0].value.length, 1024);
});

test('/issue view formats Firestore note timestamps and skips invalid dates', async t => {
  t.mock.method(firestore, 'getIssueById', async () => ({
    notes: [
      { text: 'Investigating', createdAt: { toDate: () => new Date(1234000) } },
      { text: 'Following up', createdAt: 'invalid' },
    ],
  }));
  const [result] = await run('view', { id: 'issue' });
  const notes = result.embeds[0].toJSON().fields.find(field => field.name.startsWith('Internal Notes'));
  assert.match(notes.value, /<t:1234:R>/);
  assert.doesNotMatch(notes.value, /NaN/);
});

test('/issue mine shows only the caller’s reports in this server and omits staff details', async t => {
  const own = {
    id: 'own', reporterId: 'reporter', summary: 'Calendar', status: 'open', guildId: 'guild',
    notes: [{ text: 'internal' }], assigneeName: 'staff', threadContext: [{ text: 'other conversation' }],
  };
  const lookup = t.mock.method(firestore, 'getRecentIssuesByReporter', async () => [
    own, { ...own, id: 'unrelated', reporterId: 'other' }, { ...own, id: 'elsewhere', guildId: 'another' },
  ]);
  const [result] = await run('mine', {}, { memberPermissions: new PermissionsBitField() });
  assert.deepEqual(lookup.mock.calls[0].arguments, ['reporter', { status: 'all', limit: 5 }]);
  const fields = result.embeds[0].toJSON().fields;
  assert.equal(fields.length, 1);
  assert.match(fields[0].value, /own/);
  assert.doesNotMatch(JSON.stringify(result), /internal|staff|other conversation/);
});

test('/issue status remains available as a private aggregate for ordinary members', async t => {
  t.mock.method(firestore, 'getIssueCounts', async () => ({
    total: 5, open: 2, closed: 2, resolved: 1, byPriority: { low: 2 },
  }));
  const [result] = await run('status', {}, { memberPermissions: new PermissionsBitField() });
  const embed = result.embeds[0].toJSON();
  assert.equal(embed.fields.find(f => f.name === 'Total').value, '**5**');
  assert.match(embed.footer.text, /issue mine/);
});

test('/issue revive invites staff and reporter to a private thread before reopening, without copying old reports', async t => {
  const calls = [];
  const thread = {
    id: 'private-thread',
    members: { add: async id => calls.push(['invite', id]) },
    send: t.mock.fn(async () => {}),
    setArchived: t.mock.fn(async () => {}),
  };
  const create = t.mock.fn(async () => thread);
  const channel = { type: ChannelType.GuildText, threads: { create } };
  const ticket = { text: 'private report', summary: 'private title', reporterId: 'op', guildId: 'guild' };
  t.mock.method(firestore, 'getIssueById', async () => ticket);
  t.mock.method(firestore, 'updateIssueStatus', async (...args) => calls.push(['write', ...args]));
  t.mock.method(console, 'warn', () => {});
  const [reply] = await run('revive', { id: 'issue' }, { channel, guild: { id: 'guild' } });
  assert.match(reply, /Revived/);
  assert.deepEqual(calls, [['invite', 'reporter'], ['invite', 'op'], ['write', 'issue', 'open', null, thread.id]]);
  const [options] = create.mock.calls[0].arguments;
  assert.equal(options.type, ChannelType.PrivateThread);
  assert.equal(options.invitable, false);
  const [message] = thread.send.mock.calls[0].arguments;
  assert.deepEqual(message.allowedMentions.users, ['op']);
  assert.doesNotMatch(JSON.stringify({ message, options }), /private title|private report/);

  t.mock.method(console, 'error', () => {});
  thread.members.add = async () => { throw new Error('Missing permission'); };
  const [failure] = await run('revive', { id: 'issue' }, { channel });
  assert.match(failure, /Could not reopen/);
  assert.equal(thread.setArchived.mock.callCount(), 1);
  assert.equal(thread.send.mock.callCount(), 1);
  assert.equal(calls.length, 3);
});
