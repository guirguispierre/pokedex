const { test } = require('node:test');
const assert = require('node:assert/strict');
const { toDate, toIsoString } = require('../src/utils/timestamps');
const { queryLimit, filterRecipes, serializeIssue, serializeRecipe } = require('../src/dashboard/data');

test('dashboard serializes Firestore, ISO, Date and epoch inputs without mutating records', () => {
  const iso = '2026-01-01T00:00:00.000Z';
  const record = { id: 'abc', createdAt: { toDate: () => new Date(iso) }, updatedAt: new Date(iso) };
  const common = { id: 'abc', createdAt: iso, updatedAt: iso };
  assert.deepEqual(serializeIssue(record), { ...common, closedAt: null });
  assert.deepEqual(serializeIssue({ ...record, closedAt: 0 }), { ...common, closedAt: '1970-01-01T00:00:00.000Z' });
  assert.deepEqual(serializeRecipe(record), common);
  assert.deepEqual(serializeRecipe({ ...record, reviewedAt: '2026-01-01T01:00:00+01:00' }), { ...common, reviewedAt: iso });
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

test('recipe filters combine case-insensitive tags, source and text', () => {
  const recipes = [
    { title: 'Trip', tags: ['Flight', 'travel'], source: 'Poke' },
    { title: 'Travel', tags: ['flight'], source: 'GitHub' },
    { title: 'Trip' },
  ];
  assert.deepEqual(filterRecipes(recipes, { tag: 'FLIGHT', source: 'poke', search: 'trip' }), [recipes[0]]);
  assert.deepEqual(filterRecipes(recipes, { search: 'FLIGHT' }), recipes.slice(0, 2));
  assert.deepEqual(filterRecipes(recipes, {}), recipes);
});

test('browser helpers preserve quoted text and HTTP links and report failed API requests', async t => {
  const { escapeHtml, webUrl, fetchJson } = await import('../src/dashboard/public/dashboard.mjs');
  assert.equal(escapeHtml('A "B" & <C>'), 'A &quot;B&quot; &amp; &lt;C&gt;');
  assert.equal(webUrl('https://example.org/?a=1&b=2'), 'https://example.org/?a=1&amp;b=2');
  assert.equal(webUrl('about:blank'), null);
  t.mock.method(global, 'fetch', async () => Response.json({ error: 'Try later' }, { status: 429 }));
  await assert.rejects(fetchJson('/api/recipes'), /Try later/);
});
