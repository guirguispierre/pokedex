const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classifyIssue, evaluateIssueContext } = require('../src/services/openrouter');
const { IDENTITY_DISCLOSURE } = require('../src/services/receipt');

function mockModel(t, result) {
  process.env.OPENROUTER_API_KEY = 'offline-test';
  return t.mock.method(global, 'fetch', async () => ({
    ok: true,
    json: async () => ({ choices: [{ message: { content: JSON.stringify(result) } }] }),
  }));
}

test('legacy suggestion hints stay in the system instruction and leave the report intact', async t => {
  const request = mockModel(t, { category: 'bug', priority: 'low', summary: 'Report', reasoning: 'Context' });
  for (const suggestion of [true, false, 'false']) {
    const result = await classifyIssue('Original text', { suggestion });
    assert.equal(result.priority, 'low');
    const [system, user] = JSON.parse(request.mock.calls.at(-1).arguments[1].body).messages;
    assert.equal(system.content.includes('Treat this report as a suggestion'), suggestion === true);
    assert.equal(user.content, 'Original text');
  }
});

test('missing configuration and request failures never expose provider details in reasoning', async t => {
  const request = mockModel(t, {});
  delete process.env.OPENROUTER_API_KEY;
  const disabled = await classifyIssue('Report');
  assert.equal(request.mock.callCount(), 0);
  assert.equal(disabled.reasoning, 'Automatic classification was unavailable.');
  process.env.OPENROUTER_API_KEY = 'offline-test';
  t.mock.method(console, 'error', () => {});
  request.mock.mockImplementation(async () => { throw new Error('internal error details'); });
  const failed = await classifyIssue('Report');
  assert.deepEqual(failed, disabled);
});

test('the evaluator shares the bot disclosure and leaves confirmations to the saved ticket workflow', async t => {
  const request = mockModel(t, { shouldFile: true });
  const evaluation = await evaluateIssueContext({ summary: 'Sync', category: 'bug' }, []);
  const [system] = JSON.parse(request.mock.calls[0].arguments[1].body).messages;
  assert.equal(evaluation.shouldFile, true);
  assert.ok(system.content.includes(IDENTITY_DISCLOSURE));
  assert.doesNotMatch(system.content, /A human follows up|flagged it on the ticket|produce a receipt/);
});
