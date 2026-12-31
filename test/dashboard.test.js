const { test } = require('node:test');
const assert = require('node:assert/strict');
const { toDate, toIsoString } = require('../src/utils/timestamps');
const { once } = require('node:events');
const { queryLimit, publicRecipePage, serializeIssue } = require('../src/dashboard/data');
const { startDashboard } = require('../src/dashboard/server');
const firestore = require('../src/services/firestore');

test('dashboard serializes Firestore, ISO, Date and epoch inputs without mutating records', () => {
  const iso = '2026-01-01T00:00:00.000Z';
  const record = { id: 'abc', createdAt: { toDate: () => new Date(iso) }, updatedAt: new Date(iso) };
  const common = { id: 'abc', createdAt: iso, updatedAt: iso };
  assert.deepEqual(serializeIssue(record), { ...common, closedAt: null });
  assert.deepEqual(serializeIssue({ ...record, closedAt: 0 }), { ...common, closedAt: '1970-01-01T00:00:00.000Z' });
  assert.equal(toIsoString('2026-01-01T01:00:00+01:00'), iso);
  assert.ok(record.updatedAt instanceof Date);
});

test('bad timestamps become null instead of failing the whole response', () => {
  const invalid = { toDate() { throw new Error('invalid timestamp'); } };
  for (const value of [null, undefined, false, NaN, new Date(NaN), 'invalid', invalid]) {
    assert.equal(toDate(value), null);
    assert.equal(toIsoString(value), null);
  }
});

test('list queries respect defaults and clamp limits at both ends', () => {
  assert.equal(queryLimit(undefined, 100), 100);
  assert.equal(queryLimit('bad', 200), 200);
  assert.equal(queryLimit('0', 200), 1);
  assert.equal(queryLimit('25', 100), 25);
  assert.equal(queryLimit('1000', 200), 500);
});

const approved = {
  status: 'approved',
  url: 'https://poke.com/r/trip',
  title: 'Trip',
  description: 'Find flights',
  tags: ['Flight', 'travel'],
  shareCount: 2,
  sharedBy: [{ id: 'first', name: 'First' }, { id: 'second', name: 'Second' }],
};

test('public recipes contain only card data and aggregate contributor counts', () => {
  const record = {
    ...approved,
    id: 'database-id', guildId: 'guild', channelId: 'channel', threadId: 'thread', messageId: 'message',
    reviewedById: 'moderator-id', reviewedBy: 'moderator', reviewedAt: new Date(), privateNotes: 'internal',
    description: 'Find flights <@123> https://discord.com/channels/example #123',
    tags: [...approved.tags, { raw: 'private' }],
  };
  assert.deepEqual(publicRecipePage([record], {}), {
    total: 1, contributorCount: 2,
    recipes: [{
      url: approved.url, source: 'Poke', title: 'Trip', description: 'Find flights',
      tags: ['Flight', 'travel'], referCode: 'trip', shareCount: 2,
    }],
  });
  assert.equal(publicRecipePage([record], { search: 'example' }).total, 0);
});

test('only approved links from recognized recipe sources appear', () => {
  const records = [
    { ...approved, status: 'pending' },
    { ...approved, url: 'https://discord.com/channels/one/two/three' },
    { ...approved, url: 'https://example.org/unknown' },
    { ...approved, url: 'invalid' },
    { ...approved, url: 'https://github.com/team/recipe' },
  ];
  const { recipes } = publicRecipePage(records, {});
  assert.deepEqual(recipes.map(r => r.source), ['GitHub']);
  assert.equal(recipes[0].referCode, null);
});

test('recipe filters combine case-insensitive tags, source and public text', () => {
  const records = [
    approved,
    { ...approved, title: 'Music', tags: ['flight'], url: 'https://github.com/music', sharedBy: [{ id: 'second' }] },
  ];
  const matches = publicRecipePage(records, { tag: 'FLIGHT', source: 'poke', search: 'trip' });
  assert.deepEqual(matches.recipes.map(r => r.title), ['Trip']);
  assert.equal(publicRecipePage(records, { search: 'FLIGHT' }).total, 2);
  assert.equal(publicRecipePage(records, {}).contributorCount, 2);
  assert.equal(publicRecipePage(records, { source: 'github' }).contributorCount, 1);
  assert.equal(publicRecipePage(records, { search: ' GitHub ' }).total, 1);
  assert.equal(publicRecipePage([{ ...approved, url: 'https://poke.com/r/code' }], { search: 'CODE' }).total, 1);
});

test('configured dashboard requires a header for issue data while recipe cards remain public', async t => {
  t.mock.method(firestore, 'getApprovedRecipes', async () => [approved]);
  t.mock.method(firestore, 'getIssueCounts', async () => ({ total: 1 }));
  t.mock.method(firestore, 'isEnabled', () => true);
  const server = startDashboard({ DASHBOARD_PORT: '0', DASHBOARD_API_KEY: 'fixture' });
  t.after(() => new Promise(resolve => { server.close(resolve); }));
  await once(server, 'listening');
  const { address, port } = server.address();
  assert.equal(address, '127.0.0.1');
  const base = `http://127.0.0.1:${port}/api`;
  const cards = await fetch(`${base}/recipes`).then(response => response.json());
  assert.deepEqual(cards, publicRecipePage([approved], {}));
  assert.equal((await fetch(`${base}/issues`)).status, 401);
  assert.equal((await fetch(`${base}/issues/abc`)).status, 401);
  assert.equal((await fetch(`${base}/stats?api_key=fixture`)).status, 401);
  const stats = await fetch(`${base}/stats`, { headers: { 'X-API-Key': 'fixture' } });
  assert.equal(stats.status, 200);
  assert.equal(stats.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await stats.json(), { total: 1 });
});

test('browser helpers preserve quoted text and HTTP links and report failed API requests', async t => {
  const { escapeHtml, webUrl, fetchJson } = await import('../src/dashboard/public/dashboard.mjs');
  assert.equal(escapeHtml('A "B" & <C>'), 'A &quot;B&quot; &amp; &lt;C&gt;');
  assert.equal(webUrl('https://example.org/?a=1&b=2'), 'https://example.org/?a=1&amp;b=2');
  assert.equal(webUrl('about:blank'), null);
  t.mock.method(global, 'fetch', async () => Response.json({ error: 'Try later' }, { status: 429 }));
  await assert.rejects(fetchJson('/api/recipes'), /Try later/);
});

test('a keyless dashboard permits direct local use but declines forwarded issue requests', async t => {
  const counts = t.mock.method(firestore, 'getIssueCounts', async () => ({ total: 3 }));
  t.mock.method(firestore, 'isEnabled', () => true);
  const server = startDashboard({ DASHBOARD_PORT: '0' });
  t.after(() => new Promise(resolve => { server.close(resolve); }));
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/api/stats`;
  const forwarded = await fetch(url, { headers: { 'X-Forwarded-For': '192.0.2.1' } });
  assert.equal(forwarded.status, 403);
  assert.equal(counts.mock.callCount(), 0);
  const direct = await fetch(url);
  assert.deepEqual(await direct.json(), { total: 3 });
  assert.equal(direct.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(direct.headers.get('cache-control'), 'no-store');
});

test('production without a dashboard key serves recipes but no staff data', async t => {
  t.mock.method(firestore, 'getApprovedRecipes', async () => [approved]);
  const counts = t.mock.method(firestore, 'getIssueCounts', async () => ({ total: 1 }));
  t.mock.method(firestore, 'isEnabled', () => true);
  for (const env of [{ NODE_ENV: 'production' }, { DYNO: 'worker.1', DASHBOARD_API_KEY: 'changeme' }]) {
    const server = startDashboard({ DASHBOARD_PORT: '0', ...env });
    t.after(() => new Promise(resolve => { server.close(resolve); }));
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}/api`;
    assert.equal((await fetch(`${url}/stats`)).status, 403);
    assert.equal((await fetch(`${url}/issues`)).status, 403);
    assert.equal((await fetch(`${url}/recipes`)).status, 200);
  }
  assert.equal(counts.mock.callCount(), 0);
});


test('issue stats and combined filters use the same loaded rows across all statuses', async () => {
  const { selectIssues } = await import('../src/dashboard/public/dashboard.mjs');
  const issues = [
    { status: 'open', priority: 'high', category: 'bug', number: 12 },
    { status: 'fixed', priority: 'high', category: 'bug', number: 23 },
    { status: 'acknowledged', priority: 'low', category: 'suggestion', reporterName: 'Alice' },
  ];
  assert.equal(selectIssues(issues).length, 3);
  assert.equal(selectIssues(issues, { priority: 'high' }).length, 2);
  assert.deepEqual(selectIssues(issues, { status: 'fixed', priority: 'high', search: '23' }), [issues[1]]);
  assert.deepEqual(selectIssues(issues, { category: 'suggestion', search: ' ALICE ' }), [issues[2]]);
});

test('unavailable storage does not look like an empty dashboard', async t => {
  t.mock.method(firestore, 'isEnabled', () => false);
  const server = startDashboard({ DASHBOARD_PORT: '0', DASHBOARD_API_KEY: 'fixture' });
  t.after(() => new Promise(resolve => { server.close(resolve); }));
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/api`;
  assert.equal((await fetch(`${url}/issues`)).status, 401);
  assert.equal((await fetch(`${url}/recipes`)).status, 503);
  for (const endpoint of ['issues', 'stats', 'issues/example']) {
    const response = await fetch(`${url}/${endpoint}`, { headers: { 'X-API-Key': 'fixture' } });
    assert.equal(response.status, 503);
  }
});

test('missing recipe titles use only approved public text or the source', () => {
  const { recipes } = publicRecipePage([
    { ...approved, title: 'Untitled Recipe', description: 'Find flights' },
    { ...approved, title: '<@123456789012345678>', description: 'https://example.org' },
  ], {});
  assert.deepEqual(recipes.map(recipe => recipe.title), ['Find flights', 'Poke recipe']);
});
