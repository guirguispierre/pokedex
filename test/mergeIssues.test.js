const { test } = require('node:test');
const assert = require('node:assert/strict');
const admin = require('firebase-admin');
const { MessageFlags, PermissionFlagsBits, PermissionsBitField } = require('discord.js');
const { mergeIssues } = require('../src/services/mergeIssues');

function fakeDb(records, failOn) {
  const issues = new Map(Object.entries(records));
  return {
    issues,
    collection: () => ({ doc: id => ({ id }) }),
    async runTransaction(run) {
      const writes = new Map();
      const result = await run({
        getAll: async (...refs) => refs.map(({ id }) => ({
          id, exists: issues.has(id), data: () => issues.get(id),
        })),
        update({ id }, fields) {
          if (id === failOn) throw new Error('write failed');
          writes.set(id, { ...issues.get(id), ...fields });
        },
      });
      for (const [id, record] of writes) issues.set(id, record);
      return result;
    },
  };
}

const params = {
  targetId: 'a', sourceIds: ['b'], user: { id: 'mod', username: 'Moderator' },
  reason: 'Same bug', guildId: 'guild',
};

test('manual merge preserves context metadata, deduplicates input and is safe to repeat', async () => {
  const entry = { text: 'reply', addedAt: '2026-02-01', sourceMessageId: 'm1' };
  const db = fakeDb({
    a: { threadId: 'original', threadContext: [entry], reporterId: 'alice', attachments: [{ url: '1' }] },
    b: {
      threadId: 'duplicate', text: 'full report', reporterIds: ['alice', { id: 'bob', name: 'Bob' }],
      notes: [{ text: 'internal' }], additionalContext: [{ text: 'details' }],
      threadContext: [entry, { text: 'second', sourceMessageId: 'm2' }], attachments: [{ url: '1' }, { url: '2' }],
    },
  });
  const { target, skipped } = await mergeIssues(db, { ...params, sourceIds: ['b', 'missing', 'b'] });
  assert.deepEqual(skipped, ['missing']);
  assert.deepEqual(target.reporterIds.map(r => r.id), ['alice', 'bob']);
  assert.deepEqual(target.attachments.map(a => a.url), ['1', '2']);
  assert.equal(target.threadId, 'original');
  assert.deepEqual(target.threadContext[0], entry);
  assert.equal(target.threadContext.length, 3);
  assert.match(target.threadContext[1].text, /full report/);
  assert.equal(target.threadContext[2].sourceMessageId, 'm2');
  assert.equal(target.notes[0].text, 'internal');
  assert.equal(target.additionalContext[0].text, 'details');
  assert.deepEqual(target.mergeHistory[0].sourceIssueIds, ['b']);
  assert.deepEqual(target.mergeHistory[0].sourceThreadIds, ['duplicate']);
  assert.equal(db.issues.get('b').threadId, null);
  assert.equal(db.issues.get('b').mergedInto, 'a');
  assert.ok((await mergeIssues(db, params)).error);
  assert.equal(db.issues.get('a').mergeHistory.length, 1);
});

test('source write failure leaves every source and target unchanged', async () => {
  const db = fakeDb({ a: {}, b: {}, c: {} }, 'c');
  await assert.rejects(mergeIssues(db, { ...params, sourceIds: ['b', 'c'] }), /write failed/);
  assert.deepEqual([...db.issues.values()], [{}, {}, {}]);
});

test('invalid targets, self-merges and foreign sources do not write', async () => {
  const db = fakeDb({ a: {}, b: { guildId: 'other' }, c: { status: 'merged' } });
  for (const change of [{ targetId: 'c' }, { targetId: 'missing' }, { sourceIds: ['a'] }, { sourceIds: ['bad/id'] }, {}]) {
    assert.ok((await mergeIssues(db, { ...params, ...change })).error);
  }
  assert.deepEqual(db.issues.get('a'), {});
});

test('reorganize checks current status, transfers thread ownership, and counts only committed sources', async t => {
  const canonical = { id: 'a', guildId: params.guildId, status: 'open', threadId: 'old', summary: 'Calendar' };
  const duplicates = [
    { id: 'b', guildId: params.guildId, status: 'open', threadId: 'new' },
    { id: 'c', guildId: params.guildId, status: 'open' },
  ];
  const db = fakeDb({ a: canonical, b: duplicates[0], c: { ...duplicates[1], status: 'closed' } });
  t.mock.getter(admin, 'firestore', () => () => db);
  t.mock.method(require('../src/services/firestore'), 'getOpenIssues', async () => [canonical, ...duplicates]);
  t.mock.method(require('../src/services/duplicates'), 'findDuplicateClustersAI', async () => [
    { canonical, duplicates, reason: 'same' },
  ]);
  const editReply = t.mock.fn();
  const deferReply = t.mock.fn();
  await require('../src/commands/feedbacktriage').execute({
    user: params.user, guildId: params.guildId, options: { getSubcommand: () => 'reorganize' },
    memberPermissions: new PermissionsBitField(PermissionFlagsBits.ManageMessages), deferReply, editReply,
  });
  assert.deepEqual(deferReply.mock.calls[0].arguments, [{ flags: MessageFlags.Ephemeral }]);
  assert.equal(db.issues.get('a').threadId, 'new');
  assert.equal(db.issues.get('a').mergeHistory[0].sourceIssueId, 'b');
  assert.equal(db.issues.get('b').threadId, null);
  assert.equal(db.issues.get('b').status, 'merged');
  assert.equal(db.issues.get('c').status, 'closed');
  assert.match(editReply.mock.calls.at(-1).arguments[0].embeds[0].data.description, /merged \*\*1\*\*/);
});
