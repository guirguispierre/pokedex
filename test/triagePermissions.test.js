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
    { id: 'internal-ticket', summary: 'private feedback', status: 'open', createdAt: new Date() },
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
  t.mock.method(firestore, 'getForumIssues', async () => [{ summary: 'feedback' }]);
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
