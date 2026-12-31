const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { fakeStaffChannel, fakeStaffGuild } = require('./helpers/staffChannels');
const timers = require('node:timers/promises');
const { ChannelType } = require('discord.js');
const config = require('../src/config/config');
const firestore = require('../src/services/firestore');
const agent = require('../src/services/agentTriage');
const triage = require('../src/services/triage');
const { processIssue, processIssueForced } = require('../src/services/pipeline');
const { handleForumPost } = require('../src/triggers/forum');
const pokedexbug = require('../src/commands/pokedexbug');
const { reportContext } = require('./helpers/reportContext');
const { fakeMessage } = require('./helpers/mocks');

before(async () => {
  delete process.env.POKEDEX_DISABLE_TRIAGE;
  delete process.env.OPENROUTER_API_KEY;
  await config.init();
});

const classification = { summary: 'Calendar sync broke', category: 'bug', priority: 'medium', reasoning: 'No events' };
const screenshot = { url: 'https://cdn.example.com/s.png', name: 's.png', contentType: 'image/png', size: 1200 };

function setup(t) {
  const message = fakeMessage({ content: 'Calendar is broken', attachments: [screenshot] });
  const { guild, channel } = reportContext();
  message.guild = guild;
  message.channel = channel;
  message.reply = t.mock.fn(async () => {});
  const classify = t.mock.method(agent, 'triageIssue', async () => classification);
  const exact = t.mock.method(firestore, 'isDuplicate', async () => false);
  const issues = t.mock.method(firestore, 'getOpenIssues', async () => []);
  const save = t.mock.method(firestore, 'saveIssue', async () => 'saved');
  const post = t.mock.method(triage, 'postIssueEmbed', async () => 'embed');
  return { message, classify, exact, issues, save, post };
}

test('manual override reuses normal filing, skipping only semantic checks and a second acknowledgement', async t => {
  const { message, classify, issues, save, post } = setup(t);
  const parent = { author: 'bob', content: 'Calendar is broken' };
  await processIssue(message, message.content, { trigger: 'mention', parentMessage: parent });
  const id = await processIssueForced(message, message.content);
  assert.equal(id, 'saved');
  assert.equal(issues.mock.callCount(), 1);
  assert.equal(message.reply.mock.callCount(), 1);
  assert.equal(post.mock.callCount(), 2);
  assert.equal(classify.mock.calls[0].arguments[0].parentMessage, parent);
  assert.deepEqual(classify.mock.calls[1].arguments[0].images, [screenshot.url]);
  const records = save.mock.calls.map(({ arguments: [record] }) => record);
  assert.equal(records[0].attachments[0].isImage, true);
  assert.deepEqual(records[1], { ...records[0], lastEvaluatedAt: records[1].lastEvaluatedAt });
});

test('manual override still rejects an exact duplicate before classification', async t => {
  const { message, classify, exact } = setup(t);
  exact.mock.mockImplementation(async () => true);
  assert.equal(await processIssueForced(message, 'text'), null);
  assert.equal(classify.mock.callCount(), 0);
});

test('failed writes never produce buttons or acknowledgements for a phantom issue', async t => {
  const { message, save, post } = setup(t);
  save.mock.mockImplementation(async () => { throw new Error('offline'); });
  await assert.rejects(processIssue(message, message.content), /offline/);
  assert.equal(post.mock.callCount(), 0);
  assert.match(message.reply.mock.calls[0].arguments[0], /Failed to save/);
});

test('missing follow-up target falls through to filing instead of claiming an absent issue', async t => {
  const { message, classify } = setup(t);
  classify.mock.mockImplementation(async () => ({
    ...classification, mentionType: 'followup_on_existing', evidence: { related_issues: ['gone'] },
  }));
  t.mock.method(firestore, 'appendThreadContext', async () => null);
  assert.equal(await processIssue(message, message.content, { trigger: 'mention' }), 'saved');
});

test('a rejected Discord notification cannot recreate a merged forum placeholder', async t => {
  const { message, issues } = setup(t);
  const issue = {
    ...classification, id: 'existing', reporterId: message.author.id, status: 'open',
    guildId: 'g1', channelId: 'forum', threadId: 'sibling', source: 'forum',
  };
  issues.mock.mockImplementation(async () => [{ id: 'saved', ...classification }, issue]);
  t.mock.method(console, 'error', () => {});
  const link = t.mock.method(firestore, 'importForumContext', async () => issue);
  const update = t.mock.method(firestore, 'updateIssueFields', async () => {});
  const thread = {
    ...message.channel, type: ChannelType.PublicThread, id: 'thread', ownerId: message.author.id, guild: message.guild, name: 'calendar',
    parent: { name: 'feedback', type: ChannelType.GuildForum }, parentId: 'forum',
    join: async () => {}, fetchStarterMessage: async () => message,
    send: async () => { throw new Error('unavailable'); },
  };
  message.channel = thread;
  await handleForumPost(thread);
  const [targetId, details] = link.mock.calls[0].arguments;
  assert.equal(targetId, 'existing');
  assert.equal(details.threadId, 'thread');
  assert.equal(details.placeholderId, 'saved');
  assert.equal(details.entries[0].sourceMessageId, message.id);
  assert.equal(update.mock.callCount(), 0);
});

test('/pokedexbug honors explicit choices and only confirms delivery for posted embeds', async t => {
  const { message, post, save } = setup(t);
  post.mock.mockImplementation(async () => null);
  const options = { priority: 'critical', category: 'security', description: 'failure', title: 'report' };
  const editReply = t.mock.fn(async () => {});
  await pokedexbug.execute({
    user: message.author, guild: message.guild, guildId: message.guild.id, channelId: message.channel.id,
    options: { getString: key => options[key], getAttachment: () => screenshot },
    deferReply: async () => {}, editReply,
  });
  const [issue] = save.mock.calls[0].arguments;
  assert.equal(issue.priority, 'critical');
  assert.equal(issue.category, 'security');
  assert.equal(issue.target, 'pokedex_bot');
  assert.equal(issue.summary, options.title);
  assert.doesNotMatch(editReply.mock.calls[0].arguments[0], /sent to/);
});

test('numbered fallback ticket keeps its prefix, fits Discord and stores both IDs together', async t => {
  const channel = fakeStaffChannel({ name: 'eng-triage' });
  const send = t.mock.method(channel, 'send', async () => ({ id: 'msg' }));
  const update = t.mock.method(firestore, 'updateIssueFields', async () => {});
  const issue = {
    number: 42, target: 'pokedex_bot', summary: 'x'.repeat(300), reasoning: 'x'.repeat(1500),
    attachments: Array(30).fill(screenshot),
  };
  await triage.postIssueEmbed(fakeStaffGuild({ channels: [channel] }), issue, 'ticket');
  const embed = send.mock.calls[0].arguments[0].embeds[0].toJSON();
  assert.match(embed.title, /^#42 — \[Pokedex bot\]/);
  assert.ok(embed.fields.some(field => field.name === 'Routing' && field.value.includes('unavailable')));
  assert.ok(embed.title.length <= 256);
  assert.ok(embed.fields.every(field => field.value.length <= 1024));
  assert.deepEqual(update.mock.calls[0].arguments, ['ticket', { triageChannelId: channel.id, triageMessageId: 'msg' }]);
});

test('feedback themes preserve their five button IDs before and after persistence', () => {
  for (const [id, prefix] of [[null, 'fb'], ['abc', 'triage']]) {
    const buttons = triage.buildFeedbackThemeButtons(id, 0).toJSON().components;
    assert.deepEqual(buttons.map(b => b.custom_id), ['ack', 'fix', 'wontfix', 'escalate', 'delete']
      .map(action => `${prefix}_${action}_${id || 0}`));
  }
});

test('starter message retries handle both transient errors and empty responses without a final delay', async t => {
  const { getStarterMessage } = require('../src/utils/getStarterMessage');
  const delay = t.mock.method(timers, 'setTimeout', async () => {});
  const fetchStarterMessage = t.mock.fn(async () => null);
  fetchStarterMessage.mock.mockImplementationOnce(async () => { throw new Error('not yet'); });
  assert.equal(await getStarterMessage({ fetchStarterMessage }), null);
  assert.equal(fetchStarterMessage.mock.callCount(), 3);
  assert.deepEqual(delay.mock.calls.map(call => call.arguments[0]), [2000, 2000]);
});

test('a failed metadata write is logged without retrying a delivered embed', async t => {
  const channel = fakeStaffChannel({ name: 'eng-triage' });
  const send = t.mock.method(channel, 'send', async () => ({ id: 'msg' }));
  const error = t.mock.method(console, 'error', () => {});
  t.mock.method(firestore, 'updateIssueFields', async () => { throw new Error('offline'); });
  const id = await triage.postIssueEmbed(fakeStaffGuild({ channels: [channel] }), classification, 'ticket');
  assert.equal(id, 'msg');
  assert.equal(send.mock.callCount(), 1);
  assert.match(error.mock.calls[0].arguments[0], /ticket.*chan1\/msg/);
});

test('a reaction checks for an exact duplicate only once before filing', async t => {
  const { handleReaction } = require('../src/triggers/reaction');
  const { message, exact, save } = setup(t);
  message.channel.isThread = () => false;
  await handleReaction({ message, emoji: { name: '🐛' }, count: 1 }, { bot: false });
  await timers.setImmediate();
  assert.equal(exact.mock.callCount(), 1);
  assert.equal(save.mock.callCount(), 1);
});

test('context completion, reclassification and new details are visible in one edit', async t => {
  const { processEvaluation } = require('../src/services/contextEvaluator');
  process.env.OPENROUTER_API_KEY = 'unit-test';
  t.after(() => { delete process.env.OPENROUTER_API_KEY; });
  const request = t.mock.method(global, 'fetch', async () =>
    Response.json({ choices: [{ message: { content: JSON.stringify(classification) } }] }));
  const channel = fakeStaffChannel({ name: 'pokedex-testing' });
  const edit = t.mock.fn(async () => {});
  channel.messages.fetch = async () => ({ edit });
  const update = t.mock.method(firestore, 'updateIssueFields', async () => {});
  t.mock.method(firestore, 'updateIssueClassification', async () => {});
  const issue = { id: 'ticket', text: 'problem', target: 'pokedex_bot', summary: 'old', triageMessageId: 'msg' };
  const result = await processEvaluation(fakeStaffGuild({ channels: [channel] }), issue, issue.id, {
    complete: true, triageUpdate: 'details', reclassify: true,
  });
  assert.ok(request.mock.calls[0].arguments[1].signal instanceof AbortSignal);
  assert.equal(result.target, 'pokedex_bot');
  assert.equal(update.mock.callCount(), 1);
  assert.equal(edit.mock.callCount(), 1);
  const embed = edit.mock.calls[0].arguments[0].embeds[0].toJSON();
  assert.match(embed.title, /Calendar sync broke/);
  assert.ok(embed.fields.some(f => f.name.includes('Context Complete')));
  assert.ok(embed.fields.some(f => f.value === 'details'));
});

test('duplicate replies and component IDs omit the other report and staff details', async t => {
  const { message, issues } = setup(t);
  const issue = {
    ...classification, id: 'internal-id', guildId: 'g1', channelId: 'c1', status: 'open',
    reporterName: 'other-reporter', notes: [{ text: 'staff-only' }],
  };
  issues.mock.mockImplementation(async () => [issue]);
  t.mock.method(firestore, 'appendThreadContext', async () => issue);
  await processIssue(message, message.content);
  const [payload] = message.reply.mock.calls[0].arguments;
  assert.doesNotMatch(JSON.stringify(payload), /internal-id|other-reporter|staff-only|Calendar sync broke/);
  assert.equal(payload.components[0].components[0].data.custom_id, `dupe_confirm_${message.id}`);
  assert.deepEqual(payload.allowedMentions, { parse: [], repliedUser: false });
});

test('private channels add neither parent text nor duplicate candidates to classification', async t => {
  const { message, classify, issues } = setup(t);
  message.channel.type = ChannelType.PrivateThread;
  await processIssue(message, message.content, { trigger: 'mention', parentMessage: { content: 'private reply' } });
  assert.equal(classify.mock.calls[0].arguments[0].parentMessage, null);
  assert.equal(issues.mock.callCount(), 0);
});

test('matching forum posts stay local, unrelated and foreign summaries never reach the model', async t => {
  const { findMatchingIssue } = require('../src/services/issueIntake');
  const scope = reportContext();
  Object.assign(scope.channel, { type: ChannelType.PublicThread, parentId: 'forum', parent: { type: ChannelType.GuildForum } });
  const sibling = {
    id: 'sibling', guildId: 'g1', channelId: 'forum', threadId: 'other', source: 'forum',
    status: 'open', summary: 'Different issue', text: 'Different problem',
  };
  const candidates = [sibling, { ...sibling, guildId: 'other', summary: classification.summary }];
  t.mock.method(firestore, 'getOpenIssues', async () => candidates);
  process.env.OPENROUTER_API_KEY = 'unit-test';
  t.after(() => { delete process.env.OPENROUTER_API_KEY; });
  const request = t.mock.method(global, 'fetch', async () => Response.json({}));
  assert.equal(await findMatchingIssue(classification, 'Calendar', scope), null);
  sibling.summary = classification.summary;
  assert.equal((await findMatchingIssue(classification, 'Calendar', scope)).issue.id, 'sibling');
  assert.equal(request.mock.callCount(), 0);
});

test('suggestions are saved verbatim and the classification hint stays out of the report', async t => {
  const { handleReaction } = require('../src/triggers/reaction');
  const { message, classify, save } = setup(t);
  message.channel.isThread = () => false;
  message.content = 'Add a monthly view';
  classify.mock.mockImplementation(async ({ text }) => agent.fallbackClassification(text, 'offline'));
  await handleReaction({ message, emoji: { name: '💡' }, count: 1 }, { bot: false });
  await timers.setImmediate();
  const [request] = classify.mock.calls[0].arguments;
  assert.equal(request.triggerHint, 'suggestion');
  assert.equal(request.text, message.content);
  assert.equal(save.mock.calls[0].arguments[0].text, message.content);
  assert.equal(save.mock.calls[0].arguments[0].category, 'suggestion');
  const response = message.reply.mock.calls[0].arguments[0];
  assert.equal(response.embeds[0].data.title, 'Report saved');
  assert.doesNotMatch(JSON.stringify(response), /Agent fallback|offline|SUGGESTION\/FEATURE|Issue ID/);
});

test('the follow-up question and saved report arrive in one message', async t => {
  const { message, classify } = setup(t);
  message.channel.isThread = () => true;
  message.channel.send = t.mock.fn(async () => {});
  classify.mock.mockImplementation(async () => ({ ...classification, follow_up: 'Which calendar?' }));
  t.mock.method(firestore, 'updateIssueThreadId', async () => {});
  await processIssue(message, message.content);
  assert.equal(message.channel.send.mock.callCount(), 1);
  const [reply] = message.channel.send.mock.calls[0].arguments;
  assert.equal(reply.content, `<@${message.author.id}> Which calendar?`);
  assert.deepEqual(reply.allowedMentions, { parse: [], users: [message.author.id] });
  assert.doesNotMatch(JSON.stringify(reply.embeds), /Which calendar|Issue ID/);
});

test('queue overload tells the new reporter to retry and preserves all accepted reports in order', async t => {
  const { enqueue } = require('../src/services/queue');
  const message = { reply: t.mock.fn(async () => {}) };
  const processed = [];
  let release;
  enqueue(message, () => new Promise(resolve => { release = resolve; }));
  for (let i = 0; i < 51; i++) await enqueue(message, async () => { processed.push(i); });
  release();
  await timers.setImmediate();
  assert.deepEqual(processed, Array.from({ length: 50 }, (_, index) => index));
  assert.equal(message.reply.mock.callCount(), 1);
  assert.match(message.reply.mock.calls[0].arguments[0].content, /not saved/);
});

test('links point to the original Discord location and are omitted for analysis records', () => {
  const issue = { guildId: 'g', channelId: 'c', threadId: 't', messageId: 'm' };
  assert.equal(triage.issueMessageUrl(issue), 'https://discord.com/channels/g/c/m');
  assert.equal(triage.issueMessageUrl({ ...issue, source: 'recovered' }), 'https://discord.com/channels/g/t/m');
  for (const source of ['forum', 'feedback-scrape', 'feedback-triage']) {
    assert.equal(triage.issueMessageUrl({ ...issue, source }), 'https://discord.com/channels/g/m/m');
  }
  for (const source of ['mcp', 'feedback']) assert.equal(triage.issueMessageUrl({ ...issue, source }), null);
  const legacy = { ...issue, messageId: 'feedback-123', channelId: 'feedback-analysis', text: 'Calendar\nDetails' };
  const embed = triage.buildIssueEmbed(legacy, 'ticket').toJSON();
  assert.equal(embed.title, 'Calendar');
  assert.doesNotMatch(JSON.stringify(embed), /discord.com|no reasoning|unknown/);
});
