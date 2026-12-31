const { test } = require('node:test');
const assert = require('node:assert/strict');
const admin = require('firebase-admin');
const firestore = require('../src/services/firestore');
const config = require('../src/config/config');
const { decidePendingIssue } = require('../src/services/mcpApproval');

function mockDatabase(t, db) {
  const getDb = () => db;
  getDb.FieldValue = admin.firestore.FieldValue;
  t.mock.getter(admin, 'firestore', () => getDb);
  t.mock.getter(admin, 'apps', () => [{}]);
  process.env.FIREBASE_SERVICE_ACCOUNT = JSON.stringify({
    project_id: 'test', client_email: 'test@example.org',
    private_key: '-----BEGIN PRIVATE KEY-----\nfake\n-----END PRIVATE KEY-----',
  });
  firestore.init();
  assert.equal(firestore.isEnabled(), true);
}

function issues(t, data) {
  let nextId = 0;
  const doc = (id = `child-${++nextId}`) => ({ id, update: patch => Object.assign(data[id], patch) });
  mockDatabase(t, {
    collection: () => ({ doc }),
    runTransaction: async run => {
      const writes = [];
      const result = await run({
        get: async ref => ({ id: ref.id, exists: !!data[ref.id], data: () => data[ref.id] }),
        update: (ref, patch) => writes.push(() => ref.update(patch)),
        set: (ref, entry) => writes.push(() => { data[ref.id] = entry; }),
        create: (ref, entry) => writes.push(() => { data[ref.id] = entry; }),
        delete: ref => writes.push(() => { delete data[ref.id]; }),
      });
      for (const write of writes) write();
      return result;
    },
  });
}

test('repeated forum imports retain unrelated context and deduplicate by message ID', async t => {
  const docs = {
    target: { reporterIds: ['a'], threadContext: [{ text: 'A separate note' }], attachments: [{ url: 'one' }] },
    source: { threadId: 'thread' },
  };
  issues(t, docs);
  const input = {
    threadId: 'thread',
    reporters: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }],
    entries: [{ text: 'First', sourceMessageId: '1' }, { text: 'Second', sourceMessageId: '2' }],
    attachments: [{ url: 'two' }],
  };
  await firestore.importForumContext('target', {
    ...input, previousIssueId: 'source', mergeRecord: { mergedByUserId: 'mod' },
  });
  assert.equal(docs.source.threadId, null);
  assert.equal(docs.source.mergedInto, 'target');
  await firestore.importForumContext('target', input);
  await firestore.appendThreadContext('target', 'Second', '2');
  const result = await firestore.appendThreadContext('target', 'Second', '3');
  assert.deepEqual(result.threadContext.map(c => c.text), ['A separate note', 'First', 'Second', 'Second']);
  assert.deepEqual(result.attachments.map(a => a.url), ['one', 'two']);
  assert.equal(result.reporterIds.length, 2);
  assert.equal(await firestore.appendThreadContext('missing', 'sample'), null);
});

test('a forum merge only consumes a placeholder belonging to that thread', async t => {
  const docs = { target: {}, pending: { initialProcessing: true, threadId: 'thread' } };
  issues(t, docs);
  const input = { reporters: [], entries: [], placeholderId: 'pending' };
  await assert.rejects(firestore.importForumContext('target', { ...input, threadId: 'other' }), /no longer pending/);
  assert.deepEqual(docs.target, {});
  assert.ok(docs.pending);
  await firestore.importForumContext('target', { ...input, threadId: 'thread' });
  assert.equal(docs.target.threadId, 'thread');
  assert.equal(docs.pending, undefined);
});

test('reopening clears stale resolution, closure and soft deletion fields in one update', async t => {
  const docs = { ticket: {} };
  issues(t, docs);
  await firestore.updateIssueStatus('ticket', 'deleted', 'mod');
  assert.equal(docs.ticket.deletedBy, 'mod');
  await firestore.updateIssueStatus('ticket', 'open');
  for (const key of ['deletedAt', 'deletedBy', 'closedBy', 'closedAt', 'resolvedAt', 'resolvedReason', 'resolvedBy']) {
    assert.ok(docs.ticket[key].isEqual(admin.firestore.FieldValue.delete()));
  }
});

test('MCP approvals accept one decision and refuse a later conflicting click', async t => {
  const docs = { ticket: { source: 'mcp', status: 'pending' } };
  issues(t, docs);
  assert.equal((await decidePendingIssue('ticket', 'approve', { id: 'first' })).ok, true);
  assert.equal((await decidePendingIssue('ticket', 'decline', { id: 'second' })).ok, false);
  assert.equal(docs.ticket.approvedBy, 'first');
  assert.equal(docs.ticket.status, 'open');
});

test('a priority filter searches beyond the first page of recent open issues', async t => {
  const records = Array.from({ length: 52 }, (_, id) => ({
    id, data: () => ({ priority: id < 50 ? 'low' : 'high' }),
  }));
  const query = {
    offset: 0, where() { return this; }, orderBy() { return this; },
    startAfter(doc) { this.offset = doc.id + 1; return this; },
    limit(n) {
      const docs = records.slice(this.offset, this.offset + n);
      return { get: async () => ({ docs, size: docs.length }) };
    },
  };
  mockDatabase(t, { collection: () => query });
  assert.deepEqual(await firestore.getOpenIssues(1, 'high'), [{ id: 50, priority: 'high' }]);
});

test('legacy recipes count new sharers once, even when the input repeats them', async t => {
  const legacy = { id: 'legacy', ref: {}, data: () => ({ sharedBy: [{ id: 'a' }] }) };
  const recipes = { doc: () => ({}), where: () => ({ limit: () => recipes }) };
  const update = t.mock.fn();
  mockDatabase(t, {
    collection: () => recipes,
    runTransaction: run => run({ get: async ref => ref === recipes ? { docs: [legacy] } : { exists: false }, update }),
  });
  const result = await firestore.saveRecipe({ url: 'https://example.org/r', sharedBy: [{ id: 'a' }, { id: 'b' }, { id: 'b' }] });
  assert.deepEqual(result, { id: 'legacy', updated: true });
  assert.equal(update.mock.callCount(), 1);
  const [ref, patch] = update.mock.calls[0].arguments;
  assert.equal(ref, legacy.ref);
  assert.ok(patch.shareCount.isEqual(admin.firestore.FieldValue.increment(1)));
});

test('config parsing follows the declared type and retains commas in text fields', async () => {
  assert.equal(config.parseConfigValue('agent_max_tool_calls', '0'), 0);
  assert.equal(config.parseConfigValue('status_enabled', 'false'), false);
  assert.deepEqual(config.parseConfigValue('categories', 'bug'), ['bug']);
  assert.equal(config.parseConfigValue('status_poll_cron', '0,30 * * * *'), '0,30 * * * *');
  assert.throws(() => config.parseConfigValue('status_enabled', 'maybe'));
  assert.throws(() => config.parseConfigValue('agent_max_tool_calls', '-1'));
  await assert.rejects(config.resetConfigOverride('lockdown'), /Unknown config key/);
  config.setFirestoreService({ getAllConfigOverrides: async () => ({ agent_max_tool_calls: '3', categories: 'bug' }) });
  await config.init();
  assert.equal(config.getConfig('agent_max_tool_calls'), 3);
  assert.deepEqual(config.getConfig('categories'), ['bug']);
});

test('filing commits split tickets, numbers and parent exactly once across retries', async t => {
  const docs = { primary: { number: 7, status: 'open' }, issues: { next: 10 } };
  issues(t, docs);
  const fields = { filedAt: '2026-06-01', contextComplete: true };
  const children = [{ summary: 'Sync' }, { summary: 'Login' }];
  const result = await firestore.commitIssueFiling('primary', fields, children);
  assert.equal(result.number, 7);
  assert.deepEqual(result.children.map(c => c.number), [11, 12]);
  for (const { id, ...child } of result.children) assert.deepEqual(docs[id], child);
  assert.equal(docs.primary.filedAt, fields.filedAt);
  assert.equal(await firestore.commitIssueFiling('primary', fields, children), null);
  assert.equal(docs.issues.next, 12);
  assert.equal(Object.keys(docs).length, 4);
  await assert.rejects(firestore.commitIssueFiling('missing', fields, children), /Could not find/);
  assert.equal(docs.issues.next, 12);
});
