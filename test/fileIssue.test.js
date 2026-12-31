const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fileIssue } = require('../src/services/contextEvaluator');

const report = { number: 10, summary: 'Calendar events missing', category: 'bug', priority: 'high', reporterId: 'op' };
const evaluation = {
  contextFields: { expected: 'Show events', actual: 'Empty list', feature: 'Calendar', frequency: 'always' },
  distinctBugs: [{ summary: report.summary }, { summary: 'Email missing' }, { summary: 'Reminders missing' }],
};

function fixture(t, childNumbers = []) {
  const children = new Map();
  const firestore = {
    commitIssueFiling: t.mock.fn(async (_id, _patch, records) => {
      for (const child of records) {
        const id = `child-${children.size}`;
        children.set(id, { ...child, id, number: childNumbers[children.size] });
      }
      return { number: report.number, children: [...children.values()] };
    }),
  };
  const send = t.mock.fn(async () => {});
  const file = (issue = report, input = evaluation) => fileIssue({ id: 'guild' }, issue, 'primary', input, {
    firestore, thread: { send },
  });
  t.mock.method(console, 'warn', () => {});
  return { children, firestore, send, file };
}

test('a single report gets one confirmation after the filing write', async t => {
  const { file, children, send, firestore } = fixture(t);
  const result = await file(report, { contextFields: evaluation.contextFields });
  assert.equal(children.size, 0);
  assert.equal(send.mock.callCount(), 1);
  assert.ok(firestore.commitIssueFiling.mock.calls[0].arguments[1].filedAt);
  assert.deepEqual(send.mock.calls[0].arguments, [{ content: result.receipt }]);
  assert.match(result.receipt, /^Filed as #10\./);
});

test('a split lists only numbers returned by the filing transaction', async t => {
  const { children, send, file } = fixture(t, [27, 28]);
  const result = await file();
  assert.equal(children.size, 2);
  assert.equal(send.mock.callCount(), 1);
  assert.match(result.receipt, /^Filed as #10, #27, and #28\./);
  assert.doesNotMatch(result.receipt, /#11|#12/);
  for (const child of children.values()) {
    assert.equal(child.guildId, 'guild');
    assert.equal(child.splitFromIssueId, 'primary');
    assert.equal(child.category, report.category);
    assert.equal(child.priority, report.priority);
    assert.equal(child.reporterId, report.reporterId);
  }
});

test('an unnumbered primary never borrows a child number or exposes document IDs', async t => {
  const { file, send, firestore } = fixture(t);
  firestore.commitIssueFiling.mock.mockImplementationOnce(async () => ({ children: [{ id: 'child-0', number: 42 }] }));
  const result = await file({ ...report, number: undefined }, { distinctBugs: evaluation.distinctBugs.slice(0, 2) });
  assert.equal(send.mock.callCount(), 1);
  assert.match(result.receipt, /Main ticket number unavailable/);
  assert.match(result.receipt, /Also filed #42/);
  assert.doesNotMatch(result.receipt, /primary|child-0|undefined|#NaN/);
});

test('a missing child number never turns into a guessed number', async t => {
  const { children, send, file } = fixture(t);
  const { receipt } = await file();
  assert.equal(children.size, 2);
  assert.equal(send.mock.callCount(), 1);
  assert.match(receipt, /Filed 3 tickets/);
  assert.match(receipt, /Main ticket #10/);
  assert.match(receipt, /2 additional ticket numbers are unavailable/);
  assert.doesNotMatch(receipt, /#11|#12|child-/);
});

test('failed and concurrent filing attempts do not send success receipts', async t => {
  const { file, firestore, send } = fixture(t);
  firestore.commitIssueFiling.mock.mockImplementationOnce(async () => { throw new Error('write failed'); });
  await assert.rejects(file(), /write failed/);
  firestore.commitIssueFiling.mock.mockImplementationOnce(async () => null);
  assert.deepEqual(await file(), { ok: true, skipped: true });
  assert.equal(send.mock.callCount(), 0);
});

test('already filed reports skip both the split and the receipt', async t => {
  const { file, children, send } = fixture(t);
  assert.deepEqual(await file({ ...report, filedAt: '2026-05-10' }), { ok: true, skipped: true });
  assert.equal(children.size, 0);
  assert.equal(send.mock.callCount(), 0);
});

test('the first bug fills missing primary details without mixing in child context', async t => {
  const { file, children, firestore } = fixture(t, [34]);
  const { receipt } = await file(report, {
    contextFields: { actual: null },
    distinctBugs: [
      { summary: report.summary, actual: 'No events' },
      { summary: 'Sign-in failed', actual: 'No code received' },
    ],
  });
  assert.equal(firestore.commitIssueFiling.mock.calls[0].arguments[1].contextFields.actual, 'No events');
  assert.equal(children.get('child-0').contextFields.actual, 'No code received');
  assert.match(receipt, /No events/);
  assert.doesNotMatch(receipt, /No code received/);
});
