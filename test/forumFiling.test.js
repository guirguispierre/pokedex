const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: nextTick } = require('node:timers/promises');
const { ChannelType } = require('discord.js');
const { reportContext } = require('./helpers/reportContext');
const { fakeMessage } = require('./helpers/mocks');
const { handleForumPost } = require('../src/triggers/forum');
const { handleThreadMessage } = require('../src/triggers/thread');
const { IDENTITY_DISCLOSURE } = require('../src/services/receipt');
const agent = require('../src/services/agentTriage');
const context = require('../src/services/contextEvaluator');
const firestore = require('../src/services/firestore');

function forum(t) {
  const { channel, guild, reporterId } = reportContext();
  const starter = fakeMessage({ id: channel.id, content: 'Sync fails and I cannot sign in.', authorId: reporterId });
  starter.guild = guild;
  starter.channel = Object.assign(channel, {
    guild, ownerId: reporterId, type: ChannelType.PublicThread,
    parent: { type: ChannelType.GuildForum, name: 'feedback' }, parentId: 'forum',
    join: async () => {}, fetchStarterMessage: async () => starter, send: t.mock.fn(async () => {}),
  });
  const issues = [];
  t.mock.method(console, 'warn', () => {});
  t.mock.method(agent, 'triageIssue', async () => ({ summary: 'Sync fails', priority: 'high', category: 'bug' }));
  t.mock.method(firestore, 'getOpenIssues', async () => []);
  t.mock.method(firestore, 'saveIssue', async issue => {
    const id = `ticket-${issues.length}`;
    issues.push({ ...issue, id, number: issues.length ? 35 : 21 });
    return id;
  });
  t.mock.method(firestore, 'commitIssueFiling', async (id, patch, children) => {
    const parent = issues.find(issue => issue.id === id);
    if (parent.filedAt) return null;
    Object.assign(parent, patch);
    const saved = children.map((child, index) => ({ ...child, id: `split-${index}`, number: 35 + index }));
    issues.push(...saved);
    return { number: parent.number, children: saved };
  });
  t.mock.method(firestore, 'getIssueById', async id => issues.find(issue => issue.id === id));
  t.mock.method(firestore, 'updateIssueFields', async (id, patch) => Object.assign(issues.find(i => i.id === id), patch));
  t.mock.method(firestore, 'saveFeedback', async () => {});
  t.mock.method(firestore, 'setIdentityDisclosed', async () => {});
  t.mock.method(context, 'evaluateContext', async () => ({
    shouldFile: true, responseMode: 'reply', reply: 'Made-up response',
    distinctBugs: [{ summary: 'Sync fails' }, { summary: 'Sign-in fails' }],
  }));
  return { channel, issues };
}

test('a complete forum starter files and splits immediately with one receipt', async t => {
  const { channel, issues } = forum(t);
  channel.parent.availableTags = [{ id: '1', name: 'Bug' }];
  channel.appliedTags = ['1', 'missing'];
  await handleForumPost(channel);
  const [primary, child] = issues;
  assert.deepEqual(primary.forumTags, ['Bug']);
  assert.deepEqual(firestore.saveFeedback.mock.calls[0].arguments[0].forumTags, ['Bug']);
  assert.ok(primary.filedAt);
  assert.equal(child.splitFromIssueId, primary.id);
  assert.equal(child.guildId, channel.guild.id);
  assert.equal(child.summary, 'Sign-in fails');
  assert.equal(channel.send.mock.callCount(), 2);
  assert.equal(channel.send.mock.calls[0].arguments[0].content, IDENTITY_DISCLOSURE);
  assert.match(channel.send.mock.calls[1].arguments[0].content, /^Filed as #21 and #35\./);
});

test('a merged starter confirms the merge without filing or quoting the original issue', async t => {
  const { channel, issues } = forum(t);
  const existing = {
    id: 'old', source: 'forum', status: 'open', guildId: channel.guild.id, threadId: 'sibling',
    channelId: channel.parentId, text: 'Sync fails and I cannot sign in.', summary: 'Sensitive original', number: 555,
  };
  firestore.getOpenIssues.mock.mockImplementation(async () => [existing]);
  t.mock.method(firestore, 'importForumContext', async () => existing);
  await handleForumPost(channel);
  assert.equal(issues.length, 1);
  assert.equal(firestore.updateIssueFields.mock.callCount(), 0);
  assert.equal(channel.send.mock.callCount(), 1);
  const payload = channel.send.mock.calls[0].arguments[0];
  assert.match(payload.embeds[0].data.title, /Linked/);
  assert.doesNotMatch(JSON.stringify(payload), /Sensitive original|Made-up response|555|Future messages|Match|%/);
});

test('quick replies wait for the starter and attach only to the final ticket after a merge', async t => {
  const { channel, issues } = forum(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  channel.isThread = () => true;
  const starter = await channel.fetchStarterMessage();
  const reply = { ...starter, id: 'reply', content: 'Still not working' };
  const excluded = { ...reply, id: 'excluded', content: 'Do not send' };
  channel.messages.fetch = async () => new Map([starter, reply, excluded].map(m => [m.id, m]));
  const old = {
    id: 'original', source: 'forum', status: 'open', reporterId: 'other',
    channelId: channel.parentId, guildId: channel.guild.id, threadId: 'sibling', messageId: 'sibling',
    summary: 'Sensitive original', text: starter.content, number: 555,
  };
  const paused = Promise.withResolvers();
  agent.triageIssue.mock.mockImplementation(async () => paused.promise);
  firestore.getOpenIssues.mock.mockImplementation(async () => [old]);
  const linked = { ...old, threadId: channel.id, reporterIds: [{ id: channel.ownerId }], excludedMessageIds: [excluded.id] };
  t.mock.method(firestore, 'importForumContext', async () => linked);
  const lookup = t.mock.method(firestore, 'getIssueByThreadId', async () => linked);
  const append = t.mock.method(firestore, 'appendThreadContext', async () => {});
  t.mock.method(firestore, 'setIssueLastEvaluatedAt', async () => {});

  const started = handleForumPost(channel);
  const duplicateEvent = handleForumPost(channel);
  await nextTick();
  assert.equal(issues[0].initialProcessing, true);
  assert.equal(await handleThreadMessage(starter), true);
  const replies = [handleThreadMessage(reply), handleThreadMessage(excluded)];
  assert.equal(lookup.mock.callCount(), 0);
  paused.resolve({ summary: 'Sync fails', category: 'bug', priority: 'high' });
  await Promise.all([started, duplicateEvent, ...replies]);
  assert.equal(issues.length, 1);
  assert.equal(append.mock.callCount(), 1);
  assert.deepEqual(append.mock.calls[0].arguments, ['original', '[tester]: Still not working', 'reply']);

  t.mock.timers.tick(5000);
  await nextTick();
  const [report, history] = context.evaluateContext.mock.calls[1].arguments;
  assert.doesNotMatch(JSON.stringify({ report, history }), /Sensitive original|Do not send|555/);
  assert.equal(firestore.commitIssueFiling.mock.callCount(), 0);
  assert.equal(channel.send.mock.callCount(), 1);
});
