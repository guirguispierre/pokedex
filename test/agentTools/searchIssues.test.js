const { test } = require('node:test');
const assert = require('node:assert/strict');
const { searchIssues } = require('../../src/services/agentTools/searchIssues');

const { ChannelType } = require('discord.js');
const { reportContext } = require('../helpers/reportContext');

test('returns empty array when no issues', async () => {
  const out = await searchIssues({ query: 'gmail' }, reportContext());
  assert.deepEqual(out, []);
});

test('ranks by Jaccard similarity using max(summary, text * 0.8) formula', async () => {
  const issues = [
    { id: 'A', summary: 'gmail labels broken integration', text: 'unrelated content about weather forecast', status: 'open' },
    { id: 'B', summary: 'unrelated content about weather forecast', text: 'gmail labels broken integration', status: 'open' },
    { id: 'C', summary: 'totally different topic about pizza', text: 'totally different topic about pizza', status: 'open' },
  ];
  const out = await searchIssues({ query: 'gmail labels broken integration' }, reportContext({ issues }));
  assert.equal(out.length, 2);
  assert.equal(out[0].id, 'A', 'summary-match should rank first under max(sum, text*0.8)');
  assert.equal(out[1].id, 'B', 'text-match should rank second (penalized 0.8x)');
  assert.ok(out[0].similarity > out[1].similarity, 'A.similarity > B.similarity due to 0.8 penalty on text');
});

test('respects limit argument (default 5)', async () => {
  const issues = Array.from({ length: 20 }, (_, i) => ({
    id: `i${i}`, summary: `Issue ${i} about gmail`, text: 'stuff', status: 'open',
  }));
  const out = await searchIssues({ query: 'gmail', limit: 3 }, reportContext({ issues }));
  assert.equal(out.length, 3);
});

test('only matching open issues from the report channel are returned, without original text', async () => {
  const issue = { summary: 'Sync broken', text: 'private details' };
  const ctx = reportContext({ issues: [
    { ...issue, id: 'allowed' }, { ...issue, id: 'other', channelId: 'other' },
    { ...issue, id: 'foreign', guildId: 'other' }, { ...issue, id: 'closed', status: 'closed' },
    { ...issue, id: 'unknown', guildId: null }, { ...issue, id: 'pending', initialProcessing: true },
    { ...issue, id: 'thread', threadId: 'private' },
  ] });
  const result = await searchIssues({ query: 'sync', channelId: 'other' }, ctx);
  assert.deepEqual(result.map(i => i.id), ['allowed']);
  assert.equal(Object.hasOwn(result[0], 'text'), false);
  assert.deepEqual(await searchIssues({ query: 'sync' }, { firestore: ctx.firestore }), []);
  ctx.channel.viewable = false;
  assert.deepEqual(await searchIssues({ query: 'sync' }, ctx), []);
});

test('a report from a public thread cannot search its parent or sibling threads', async () => {
  const ctx = reportContext({ issues: [
    { id: 'own', summary: 'sync', channelId: 'forum', threadId: 'c1', messageId: 'c1' },
    { id: 'merged', summary: 'sync', channelId: 'forum', threadId: 'c1', messageId: 'elsewhere' },
    { id: 'parent', summary: 'sync', channelId: 'forum' },
    { id: 'sibling', summary: 'sync', channelId: 'forum', threadId: 'other', source: 'forum' },
  ] });
  ctx.channel.type = ChannelType.PublicThread;
  ctx.channel.parentId = 'forum';
  ctx.channel.parent = { type: ChannelType.GuildForum };
  assert.deepEqual((await searchIssues({ query: 'sync' }, ctx)).map(i => i.id), ['own']);
  ctx.channel.type = ChannelType.PrivateThread;
  assert.deepEqual(await searchIssues({ query: 'sync' }, ctx), []);
});
