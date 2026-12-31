'use strict';
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: nextTick } = require('node:timers/promises');
const { runThreadDecision } = require('../src/triggers/thread');

function deps() {
  const calls = { incremented: 0, filed: 0, sent: [], reacted: 0, disclosed: 0 };
  return {
    calls,
    firestore: {
      incrementQuestionTurns: async () => { calls.incremented++; },
      setIdentityDisclosed: async () => { calls.disclosed++; },
    },
    fileIssue: async () => { calls.filed++; },
    send: async (c) => { calls.sent.push(c); },
    react: async () => { calls.reacted++; },
  };
}

describe('runThreadDecision', () => {
  test('OP ask under cap increments the turn and sends the reply', async () => {
    const d = deps();
    await runThreadDecision({
      role: 'OP', issue: { questionTurns: 0, identityDisclosed: true }, issueId: 'i1',
      frustration: { frustrated: false },
      evaluation: { responseMode: 'reply', reply: 'what feature?', askedQuestion: true, contextFields: {}, distinctBugs: [] },
      deps: d,
    });
    assert.equal(d.calls.incremented, 1);
    assert.equal(d.calls.sent.length, 1);
    assert.equal(d.calls.filed, 0);
  });

  test('frustrated OP files and does not increment', async () => {
    const d = deps();
    await runThreadDecision({
      role: 'OP', issue: { questionTurns: 0, identityDisclosed: true }, issueId: 'i1',
      frustration: { frustrated: true, signal: 'ridiculous' },
      evaluation: { responseMode: 'reply', reply: 'x', askedQuestion: true, contextFields: {}, distinctBugs: [] },
      deps: d,
    });
    assert.equal(d.calls.filed, 1);
    assert.equal(d.calls.incremented, 0);
  });

  test('non-OP message does nothing', async () => {
    const d = deps();
    await runThreadDecision({
      role: 'MOD', issue: { questionTurns: 0 }, issueId: 'i1',
      frustration: { frustrated: false },
      evaluation: { responseMode: 'reply', reply: 'x', askedQuestion: true, contextFields: {}, distinctBugs: [] },
      deps: d,
    });
    assert.equal(d.calls.sent.length, 0);
    assert.equal(d.calls.filed, 0);
    assert.equal(d.calls.incremented, 0);
  });

  test('file via turn-cap sends the /addcontext notice before filing', async () => {
    const d = deps();
    d.fileSend = async (c) => { d.calls.sent.push(c); };
    await runThreadDecision({
      role: 'OP',
      issue: { questionTurns: 3, identityDisclosed: true },
      issueId: 'i1',
      frustration: { frustrated: false },
      evaluation: { responseMode: 'reply', reply: '', askedQuestion: false, contextFields: {}, distinctBugs: [] },
      deps: d,
    });
    assert.equal(d.calls.filed, 1);
    assert.ok(
      d.calls.sent.some(s => String(s).includes('/addcontext')),
      'expected the turn-cap notice (mentioning /addcontext) to be sent',
    );
  });

  test('file path discloses identity and posts receipt when not yet disclosed', async () => {
    const d = deps();
    d.fileSend = async (c) => { d.calls.sent.push(c); };
    await runThreadDecision({
      role: 'OP',
      issue: { questionTurns: 0, identityDisclosed: false },
      issueId: 'i1',
      frustration: { frustrated: true, signal: 'ridiculous' },
      evaluation: { responseMode: 'reply', reply: '', askedQuestion: false, contextFields: {}, distinctBugs: [] },
      deps: d,
    });
    assert.equal(d.calls.disclosed, 1, 'identityDisclosed flag set');
    assert.equal(d.calls.filed, 1, 'fileIssue invoked');
    // disclosure line was posted via fileSend before filing
    assert.ok(d.calls.sent.some(s => String(s).includes("automated bot")), 'identity line sent');
  });
});

test('a rate-limited reply does not count as a question or identity disclosure', async () => {
  const d = deps();
  d.send = () => false;
  await runThreadDecision({
    role: 'OP', issue: { questionTurns: 0 }, issueId: 'issue', frustration: {},
    evaluation: { askedQuestion: true, responseMode: 'reply', reply: 'What happened?' }, deps: d,
  });
  assert.equal(d.calls.incremented, 0);
  assert.equal(d.calls.disclosed, 0);
});

test('a bystander cannot cancel a pending reporter evaluation or contribute screenshots', async t => {
  const firestore = require('../src/services/firestore');
  const context = require('../src/services/contextEvaluator');
  const { fakeMessage, fakeChannel } = require('./helpers/mocks');
  const { handleThreadMessage } = require('../src/triggers/thread');
  const screenshot = url => ({ contentType: 'image/png', url });
  const op = fakeMessage({ id: '1', authorId: 'op', attachments: [screenshot('reporter')] });
  const other = fakeMessage({ id: '2', authorId: 'other', content: 'hi', attachments: [screenshot('bystander')] });
  const excluded = fakeMessage({ id: '3', authorId: 'op', attachments: [screenshot('excluded')] });
  const second = fakeMessage({ id: '4', authorId: 'second', attachments: [screenshot('second')] });
  op.channel = other.channel = fakeChannel({ messages: [op, other, excluded, second] });
  op.channel.isThread = () => true;

  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(firestore, 'getIssueByThreadId', async () => ({
    id: 'issue', reporterId: 'op', excludedMessageIds: ['3'], summary: 'prior post',
    text: 'prior post', threadContext: [{ text: 'other thread' }], notes: 'staff notes',
    reporterIds: [{ id: 'second' }],
  }));
  const append = t.mock.method(firestore, 'appendThreadContext', async () => {});
  const vision = t.mock.method(require('../src/services/agentTriage'), 'triageIssue', async () => ({}));
  const evaluate = t.mock.method(context, 'evaluateContext', async () => ({ responseMode: 'ignore' }));
  const updated = t.mock.method(firestore, 'setIssueLastEvaluatedAt', async () => {});
  await handleThreadMessage(op);
  await handleThreadMessage(other);
  t.mock.timers.tick(5000);
  await nextTick();
  assert.equal(append.mock.calls[0].arguments[2], other.id);
  assert.equal(evaluate.mock.callCount(), 1);
  assert.deepEqual(vision.mock.calls[0].arguments[0].images, ['reporter']);
  assert.deepEqual(vision.mock.calls[0].arguments[0].ctx.excludedMessageIds, ['3']);
  const [report, history] = evaluate.mock.calls[0].arguments;
  assert.deepEqual(history.map(m => m.id), ['1']);
  assert.doesNotMatch(JSON.stringify(report), /prior post|other thread|staff notes/);
  assert.equal(updated.mock.callCount(), 1);
});

test('an undelivered identity notice does not mark disclosure or prevent filing', async t => {
  const d = deps();
  d.fileSend = async () => { throw new Error('Discord unavailable'); };
  t.mock.method(console, 'error', () => {});
  await runThreadDecision({
    role: 'OP', issue: {}, issueId: 'issue', frustration: {}, evaluation: { shouldFile: true }, deps: d,
  });
  assert.equal(d.calls.disclosed, 0);
  assert.equal(d.calls.filed, 1);
});

test('a slow evaluation delays only its own thread and newer replies replace queued evaluations', async t => {
  const firestore = require('../src/services/firestore');
  const context = require('../src/services/contextEvaluator');
  const { fakeMessage, fakeChannel } = require('./helpers/mocks');
  const { handleThreadMessage } = require('../src/triggers/thread');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(firestore, 'getIssueByThreadId', async id => ({ id, channelId: id, reporterId: 'op', summary: id }));
  t.mock.method(firestore, 'appendThreadContext', async () => {});
  t.mock.method(firestore, 'setIssueLastEvaluatedAt', async () => {});
  const waiting = Promise.withResolvers();
  const evaluate = t.mock.method(context, 'evaluateContext', async () => ({ responseMode: 'ignore' }));
  evaluate.mock.mockImplementationOnce(() => waiting.promise);
  async function send(threadId, id) {
    const message = fakeMessage({ authorId: 'op', id, content: id });
    message.channel = fakeChannel({ id: threadId, messages: [message] });
    message.channel.isThread = () => true;
    await handleThreadMessage(message);
    t.mock.timers.tick(5000);
    await nextTick();
  }
  await send('one', 'first');
  await send('one', 'second');
  await send('two', 'independent');
  await send('one', 'latest');
  const evaluated = () => evaluate.mock.calls.map(call => call.arguments[1][0].id);
  assert.deepEqual(evaluated(), ['first', 'independent']);
  waiting.resolve({ responseMode: 'ignore' });
  await nextTick();
  assert.deepEqual(evaluated(), ['first', 'independent', 'latest']);
  assert.equal(firestore.appendThreadContext.mock.callCount(), 4);
});
