const { test, mock, after } = require('node:test');
const assert = require('node:assert/strict');
const { MessageFlags, PermissionFlagsBits, PermissionsBitField } = require('discord.js');
const firestore = require('../src/services/firestore');
const openrouter = require('../src/services/openrouter');
const analyze = mock.method(openrouter, 'requestJsonContent', async () => JSON.stringify({
  summary: 'private feedback', themes: [], sentiment: 'mixed', quick_wins: ['private suggestion'],
}));
const feedback = require('../src/commands/feedback');
const issue = require('../src/commands/issue');
const merge = require('../src/commands/merge');
const triage = require('../src/commands/feedbacktriage');
const addContext = require('../src/commands/addcontext');
const addMessage = require('../src/commands/addContextMessage');
const exclude = require('../src/commands/exclude');
const excludeMessage = require('../src/commands/excludeContext');
after(() => mock.restoreAll());

function interaction(t, sub, { staff = false, user = 'member', visibility = 'ephemeral' } = {}) {
  return {
    memberPermissions: new PermissionsBitField(staff ? PermissionFlagsBits.ManageMessages : 0n),
    guild: { id: 'guild' },
    channel: { id: 'thread', isThread: () => true },
    user: { id: user, username: user },
    options: {
      getSubcommand: () => sub,
      getString: name => name === 'visibility' ? visibility : 'details',
      getInteger: () => 10,
    },
    reply: t.mock.fn(async () => {}),
    async deferReply(options) { this.ephemeral = options.ephemeral || options.flags === MessageFlags.Ephemeral; },
    editReply: t.mock.fn(async () => {}),
    respond: t.mock.fn(async () => {}),
  };
}

test('ticket data, writes and autocomplete are staff-only, even when command defaults are overridden', async t => {
  for (const command of [issue, merge, triage]) {
    const input = interaction(t);
    await command.autocomplete(input);
    assert.deepEqual(input.respond.mock.calls[0].arguments, [[]]);
  }
  for (const [command, actions] of [
    [issue, ['view', 'search', 'list', 'context', 'note', 'assign', 'close', 'reopen', 'recover', 'revive']],
    [feedback, ['analyze']], [triage, ['run', 'merge', 'scrape', 'reorganize']], [merge, [null]],
  ]) {
    for (const action of actions) {
      const input = interaction(t, action);
      await command.execute(input);
      const [reply] = input.reply.mock.calls[0].arguments;
      assert.match(reply.content, /Manage Messages/);
      assert.equal(reply.flags, MessageFlags.Ephemeral);
      assert.equal(input.editReply.mock.callCount(), 0);
    }
  }
  assert.equal(analyze.mock.callCount(), 0);
});

test('feedback status only shows ticket details to staff in private', async t => {
  t.mock.method(firestore, 'getForumIssues', async () => [
    { guildId: 'guild', id: 'internal-ticket', summary: 'private feedback', status: 'open', createdAt: new Date() },
  ]);
  for (const staff of [false, true]) {
    for (const visibility of ['ephemeral', 'public']) {
      const input = interaction(t, 'status', { staff, visibility });
      await feedback.execute(input);
      const payload = JSON.stringify(input.editReply.mock.calls[0].arguments);
      assert.match(payload, /Total Forum Issues/);
      assert.equal(/internal-ticket|private feedback/.test(payload), staff && visibility === 'ephemeral');
    }
  }
});

test('public analysis contains only aggregate fields while private analysis retains report details', async t => {
  t.mock.method(firestore, 'getForumIssues', async () => [{ guildId: 'guild', summary: 'feedback' }]);
  for (const visibility of ['ephemeral', 'public']) {
    const input = interaction(t, 'analyze', { staff: true, visibility });
    await feedback.execute(input);
    const payload = JSON.stringify(input.editReply.mock.calls[0].arguments);
    assert.match(payload, /Posts Analyzed/);
    assert.equal(/private feedback|private suggestion/.test(payload), visibility === 'ephemeral');
  }
});

test('only staff or the original reporter can add context, and reporters can only promote their own messages', async t => {
  t.mock.method(firestore, 'getIssueByThreadId', async () => ({ id: 'ticket', reporterId: 'op' }));
  const save = t.mock.method(firestore, 'appendAdditionalContext', async () => ({ id: 'ticket' }));
  for (const [user, author, staff, allowed] of [
    ['op', null, false, true], ['visitor', null, false, false], ['staff', null, true, true],
    ['op', 'op', false, true], ['op', 'other', false, false], ['other', 'other', false, false],
    ['staff', 'other', true, true],
  ]) {
    const input = interaction(t, null, { user, staff });
    if (author) input.targetMessage = { id: 'source', author: { id: author }, content: 'more details' };
    save.mock.resetCalls();
    await (author ? addMessage : addContext).execute(input);
    assert.equal(input.ephemeral, true);
    assert.equal(save.mock.callCount(), Number(allowed));
    if (allowed) assert.equal(save.mock.calls[0].arguments[1].authorId, author || user);
  }
});

test('exclude actions protect other members’ messages and preferences', async t => {
  t.mock.method(firestore, 'getIssueByThreadId', async () => ({
    id: 'ticket', excludeModeUserIds: ['member', 'other'], excludedMessageIds: ['source'],
  }));
  const add = t.mock.method(firestore, 'addExcludedMessageIds', async () => {});
  const clear = t.mock.method(firestore, 'clearExclusions', async () => {});
  for (const staff of [false, true]) {
    const status = interaction(t, 'status', { staff });
    await exclude.execute(status);
    assert.equal(status.editReply.mock.calls[0].arguments[0].content.includes('other'), staff);
    await exclude.execute(interaction(t, 'clear', { staff }));
    assert.equal(clear.mock.callCount(), Number(staff));
    for (const author of ['member', 'other']) {
      const input = interaction(t, null, { staff });
      input.targetMessage = { id: 'source', author: { id: author } };
      add.mock.resetCalls();
      await excludeMessage.execute(input);
      assert.equal(add.mock.callCount(), Number(staff || author === 'member'));
    }
  }
});

test('feedback themes cite real reports, omit fabricated quotes and use no synthetic Discord links', async t => {
  const { fakeStaffChannel, fakeStaffGuild } = require('./helpers/staffChannels');
  const channel = fakeStaffChannel({ send: t.mock.fn(async () => ({ id: 'staff-post' })) });
  const input = interaction(t, 'analyze', { staff: true });
  input.guild = fakeStaffGuild({ channels: [channel] });
  t.mock.method(firestore, 'getForumIssues', async () => [
    { id: 'first', guildId: input.guild.id, reporterName: 'private-user', text: 'Calendar events disappear', threadContext: [{ text: 'Only on mobile' }] },
    { id: 'second', guildId: input.guild.id, text: 'Different problem' },
    { id: 'third', guildId: 'another', text: 'Foreign report' },
  ]);
  const save = t.mock.method(firestore, 'saveIssue', async () => 'real-id');
  const update = t.mock.method(firestore, 'updateIssueFields', async () => {});
  analyze.mock.mockImplementationOnce(async (_, prompt, data) => {
    assert.doesNotMatch(prompt, /auth-service|Direct quote from user/);
    assert.doesNotMatch(data, /private-user|Untitled|no tags|Foreign report/);
    assert.equal(JSON.parse(data)[0].post, 1);
    return JSON.stringify({
      themes: [{
        name: 'Calendar events disappear', description: 'Missing events on mobile',
        posts: [1, 1, 0, 99, '2'], user_quotes: ['Only on mobile', 'Different problem', 'made up'],
      }],
    });
  });
  await feedback.execute(input);
  const [record] = save.mock.calls[0].arguments;
  assert.deepEqual(record.sourceIssueIds, ['first']);
  assert.equal(record.messageId, undefined);
  assert.equal(record.channelId, undefined);
  assert.equal(record.text, 'Missing events on mobile\n\n> Only on mobile');
  assert.equal(record.priority, 'unclassified');
  assert.equal(record.category, 'other');
  assert.deepEqual(update.mock.calls[0].arguments, ['real-id', { triageMessageId: 'staff-post', triageChannelId: channel.id }]);
  const messages = channel.send.mock.calls.map(call => call.arguments[0]);
  assert.equal(messages.length, 2);
  assert.match(JSON.stringify(messages), /Only on mobile/);
  assert.doesNotMatch(JSON.stringify(messages), /#feedback|mixed|Different problem|made up|unknown|unassigned/);
});

test('feedback rejects unsupported themes before writing any tickets', async t => {
  t.mock.method(firestore, 'getForumIssues', async () => [{ id: 'i', guildId: 'guild', text: 'The calendar is blank' }]);
  const save = t.mock.method(firestore, 'saveIssue', async () => 'id');
  const theme = { name: 'Missing calendar events', description: 'Blank calendar', posts: [1] };
  for (const invalid of [{ posts: [2] }, { posts: null }, { name: ' ' }, { description: null }]) {
    const input = interaction(t, 'analyze', { staff: true });
    analyze.mock.mockImplementationOnce(async () => JSON.stringify({ themes: [theme, { ...theme, ...invalid }] }));
    await feedback.execute(input);
    assert.match(input.editReply.mock.calls[0].arguments[0], /No themes were saved/);
  }
  assert.equal(save.mock.callCount(), 0);
});

test('a failed feedback save leaves no active buttons or false delivery confirmation', async t => {
  const { fakeStaffChannel, fakeStaffGuild } = require('./helpers/staffChannels');
  const channel = fakeStaffChannel({ send: t.mock.fn(async () => ({ id: 'message' })) });
  t.mock.method(console, 'error', () => {});
  t.mock.method(firestore, 'getForumIssues', async () => [{ id: 'i', guildId: channel.guildId, text: 'Calendar' }]);
  t.mock.method(firestore, 'saveIssue', async () => { throw new Error('offline'); });
  for (const failSend of [false, true]) {
    const input = interaction(t, 'analyze', { staff: true });
    input.guild = fakeStaffGuild({ channels: [channel] });
    if (failSend) channel.send.mock.mockImplementationOnce(async () => { throw new Error('offline'); });
    analyze.mock.mockImplementationOnce(async () => JSON.stringify({
      themes: [{ name: 'Calendar', description: 'Missing events', posts: [1] }],
    }));
    await feedback.execute(input);
    const reply = input.editReply.mock.calls[0].arguments[0].embeds[0].toJSON();
    assert.match(reply.footer.text, /Saved 0 of 1/);
    if (failSend) assert.match(reply.footer.text, /Could not deliver/);
    else assert.deepEqual(channel.send.mock.calls[1].arguments[0].components, []);
  }
});

test('adding context distinguishes a saved note from a failed staff message update', async t => {
  const ticket = { id: 'i', reporterId: 'member', triageMessageId: 'missing' };
  t.mock.method(firestore, 'getIssueByThreadId', async () => ticket);
  const append = t.mock.method(firestore, 'appendAdditionalContext', async () => ticket);
  const input = interaction(t);
  input.targetMessage = { id: 'target', content: 'Checking mobile', author: { id: 'member', username: 'Alice' } };
  await addMessage.execute(input);
  assert.equal(append.mock.calls[0].arguments[1].sourceMessageId, 'target');
  const response = input.editReply.mock.calls[0].arguments[0].content;
  assert.match(response, /Saved.*could not update/);
  assert.doesNotMatch(response, /next refresh/);
});
