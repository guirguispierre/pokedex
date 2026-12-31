const { test } = require('node:test');
const assert = require('node:assert/strict');
const { reportContext } = require('../helpers/reportContext');
const { TOOL_SCHEMAS, dispatch } = require('../../src/services/agentTools');

test('TOOL_SCHEMAS is a non-empty array of OpenAI-shaped function tool defs', () => {
  assert.ok(Array.isArray(TOOL_SCHEMAS));
  assert.ok(TOOL_SCHEMAS.length >= 3);
  for (const t of TOOL_SCHEMAS) {
    assert.equal(t.type, 'function');
    assert.equal(typeof t.function?.name, 'string');
    assert.equal(typeof t.function?.description, 'string');
  }
});

test('dispatch returns error object for unknown tool', async () => {
  const result = await dispatch('nope_not_real', {}, {});
  assert.equal(result.error, 'unknown_tool');
});

test('search failure yields no issue content', async () => {
  const ctx = reportContext();
  ctx.firestore.searchOpenIssuesForAgent = async () => { throw new Error('unavailable'); };
  assert.deepEqual(await dispatch('search_issues', { query: 'gmail' }, ctx), []);
});

test('dispatch routes search_issues to searchIssues', async () => {
  const ctx = reportContext({ issues: [{ id: 'a', summary: 'gmail broken', text: 'labels' }] });
  const result = await dispatch('search_issues', { query: 'gmail' }, ctx);
  assert.equal(result[0].id, 'a');
});
