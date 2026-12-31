const { test, mock, after } = require('node:test');
const assert = require('node:assert/strict');
const { ChannelType, MessageFlags, PermissionFlagsBits, PermissionsBitField } = require('discord.js');
const { reportContext } = require('./helpers/reportContext');
const firestore = require('../src/services/firestore');
const { fakeChannel, fakeFirestore, fakeMessage } = require('./helpers/mocks');

const classification = {
  summary: 'Calendar sync stopped', category: 'bug', priority: 'high',
  reasoning: 'Missing events', follow_up: 'Which calendar?',
};
const classify = mock.method(require('../src/services/openrouter'), 'classifyIssue', async () => classification);
const post = mock.method(require('../src/services/triage'), 'postIssueEmbed', async () => 'embed');
const { execute } = require('../src/commands/feedbacktriage');
after(() => mock.restoreAll());

function setup(t, action, issues = []) {
  classify.mock.resetCalls();
  post.mock.resetCalls();
  const store = fakeFirestore({ issues });
  for (const name of ['saveIssue', 'getIssueById', 'getOpenIssues']) {
    t.mock.method(firestore, name, store[name]);
  }
  t.mock.method(firestore, 'getIssueByThreadId', async id => issues.find(i => i.threadId === id));
  t.mock.method(firestore, 'getAllIssuesWithThreadId', async () => issues.filter(i => i.threadId));

  const screenshot = { url: 'https://example.org/calendar.png', name: 'calendar.png', contentType: 'image/png', size: 120 };
  const starter = fakeMessage({
    id: 'starter', authorId: 'op', authorUsername: 'Alice', content: 'My events stopped syncing.',
    createdAt: new Date(1000), attachments: [screenshot],
  });
  const reply = fakeMessage({
    id: 'reply', authorId: 'reader', authorUsername: 'Bob',
    content: 'Same on iOS.', createdAt: new Date(2000),
  });
  const bot = fakeMessage({ id: 'bot', content: 'Bot notice', isBot: true, createdAt: new Date(3000) });
  const { guild, channel } = reportContext({ channelId: 'thread', guildId: 'guild', messages: [bot, reply, starter] });
  const thread = {
    ...channel, type: ChannelType.PublicThread, name: 'Calendar',
    isThread: () => true, parentId: 'forum', ownerId: 'op', appliedTags: ['tag'],
    fetchStarterMessage: async () => starter,
    send: t.mock.fn(),
  };
  const threads = [thread];
  thread.parent = {
    name: 'feedback', type: ChannelType.GuildForum, availableTags: [{ id: 'tag', name: 'Mobile' }],
    threads: { fetchActive: async () => ({ threads }) },
  };
  const replies = [];
  const interaction = {
    memberPermissions: new PermissionsBitField(PermissionFlagsBits.ManageMessages),
    channel: thread, guild, user: { id: 'mod', username: 'Moderator' },
    options: {
      getSubcommand: () => action, getChannel: () => thread.parent,
      getString: () => 'target', getBoolean: () => false, getInteger: () => 50,
    },
    deferReply: t.mock.fn(),
    editReply: payload => replies.push(payload),
  };
  return { interaction, starter, threads, replies, save: firestore.saveIssue };
}

test('run saves a tagged issue with human replies, attachments and one follow-up', async t => {
  const { interaction, replies, save } = setup(t, 'run');
  await execute(interaction);

  assert.equal(save.mock.callCount(), 1);
  const [issue] = save.mock.calls[0].arguments;
  assert.equal(issue.source, 'feedback-triage');
  assert.equal(issue.reporterName, 'Alice');
  assert.deepEqual(issue.reporterIds.map(r => r.id), ['op', 'reader']);
  assert.deepEqual(issue.forumTags, ['Mobile']);
  assert.equal(issue.attachments[0].isImage, true);
  assert.match(issue.text, /My events stopped syncing\.[\s\S]*Bob: Same on iOS\./);
  assert.doesNotMatch(issue.text, /Bot notice/);
  assert.deepEqual(issue.threadContext.map(e => e.sourceMessageId), ['reply']);
  assert.equal(post.mock.callCount(), 1);
  assert.match(replies[0].embeds[0].data.title, /Issue Created/);
  assert.equal(interaction.channel.send.mock.callCount(), 1);
  assert.equal(interaction.channel.send.mock.calls[0].arguments[0], classification.follow_up);
});

test('scrape skips linked and empty threads and creates issues without prompting the forum', async t => {
  const { interaction, threads, replies, save } = setup(t, 'scrape', [{ id: 'old', threadId: 'linked', status: 'closed' }]);
  threads.push({ id: 'linked' }, { ...fakeChannel({ id: 'empty' }), fetchStarterMessage: async () => null });
  await execute(interaction);

  assert.equal(save.mock.callCount(), 1);
  assert.equal(save.mock.calls[0].arguments[0].source, 'feedback-scrape');
  assert.equal(interaction.channel.send.mock.callCount(), 0);
  const fields = replies.at(-1).embeds[0].data.fields;
  assert.equal(fields.find(f => f.name === 'New Issues Created').value, '1');
  assert.equal(fields.find(f => f.name === 'Already Scraped').value, '1');
  assert.equal(fields.find(f => f.name.startsWith('Skipped')).value, '1');
  assert.equal(fields.find(f => f.name === 'Errors').value, '0');
});

function mockImport(t, target) {
  return t.mock.method(firestore, 'importForumContext', async (id, { entries, reporters }) => ({
    ...target, id, threadContext: entries, reporterIds: reporters,
  }));
}

test('automatic duplicate merge preserves replies separately from a long starter', async t => {
  const target = {
    ...classification, id: 'target', status: 'open', source: 'forum',
    guildId: 'guild', channelId: 'forum', threadId: 'sibling',
  };
  const { interaction, starter, save } = setup(t, 'run', [target]);
  const imported = mockImport(t, target);
  starter.content = 'x'.repeat(2000);
  await execute(interaction);

  assert.deepEqual(interaction.deferReply.mock.calls[0].arguments, [{ flags: MessageFlags.Ephemeral }]);
  assert.equal(save.mock.callCount(), 0);
  const [id, { entries }] = imported.mock.calls[0].arguments;
  assert.equal(id, 'target');
  assert.deepEqual(entries.map(e => e.sourceMessageId), ['starter', 'reply']);
  assert.ok(entries[0].text.includes(starter.content));
  assert.match(entries[1].text, /Same on iOS/);
});

test('refreshing a linked post forwards replies even when other context already exists', async t => {
  const linked = { id: 'target', threadId: 'thread', threadContext: [{ text: 'Manual note' }] };
  const { interaction } = setup(t, 'run', [linked]);
  const imported = mockImport(t, linked);
  await execute(interaction);

  assert.equal(classify.mock.callCount(), 0);
  const [, { entries }] = imported.mock.calls[0].arguments;
  assert.deepEqual(entries.map(entry => entry.sourceMessageId), ['reply']);
});

test('manual merge forwards both issue IDs, attachment and provenance in one import', async t => {
  const target = { id: 'target', status: 'open' };
  const { interaction } = setup(t, 'merge', [target, { id: 'previous', threadId: 'thread' }]);
  const imported = mockImport(t, target);
  await execute(interaction);

  assert.equal(classify.mock.callCount(), 0);
  assert.equal(imported.mock.callCount(), 1);
  const [id, data] = imported.mock.calls[0].arguments;
  assert.equal(id, 'target');
  assert.equal(data.previousIssueId, 'previous');
  assert.equal(data.threadId, 'thread');
  assert.equal(data.attachments[0].name, 'calendar.png');
  assert.equal(data.mergeRecord.mergedByUserId, 'mod');
  assert.deepEqual(data.entries.map(e => e.sourceMessageId), ['starter', 'reply']);
});

test('manual merge rejects a post already linked to the target', async t => {
  const target = { id: 'target', threadId: 'thread', status: 'open' };
  const { interaction, replies } = setup(t, 'merge', [target]);
  const imported = mockImport(t, target);
  await execute(interaction);
  assert.equal(imported.mock.callCount(), 0);
  assert.match(replies[0], /already linked/);
});

test('reorganize distinguishes a failed scan from a verified empty result and counts only submitted reports', async t => {
  const { interaction, replies } = setup(t, 'reorganize');
  const guildId = interaction.guild.id;
  const reports = Array.from({ length: 100 }, (_, i) => ({ id: String(i), guildId, summary: 'Event' }));
  reports[1].guildId = 'other';
  reports[1].summary = 'foreign';
  firestore.getOpenIssues.mock.mockImplementation(async limit => reports.slice(0, limit));
  process.env.OPENROUTER_API_KEY = 'offline';
  t.after(() => { delete process.env.OPENROUTER_API_KEY; });
  const fetch = t.mock.method(global, 'fetch', async () => Response.json({
    choices: [{ message: { content: '{}' } }],
  }));
  await execute(interaction);
  assert.match(replies.at(-1), /Could not verify/);
  assert.doesNotMatch(fetch.mock.calls[0].arguments[1].body, /foreign/);
  fetch.mock.mockImplementation(async () => Response.json({
    choices: [{ message: { content: '{"clusters":[]}' } }],
  }));
  await execute(interaction);
  assert.match(replies.at(-1).embeds[0].data.description, /Scanned \*\*59\*\*/);
});
