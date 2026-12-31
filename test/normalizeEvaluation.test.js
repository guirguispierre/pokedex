const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeEvaluation } = require('../src/services/openrouter');

describe('normalizeEvaluation', () => {
  test('preserves the response mode and reply', () => {
    const e = normalizeEvaluation({ complete: true, responseMode: 'reply', reply: 'hi?' });
    assert.equal(e.complete, true);
    assert.equal(e.responseMode, 'reply');
    assert.equal(e.reply, 'hi?');
  });

  test('defaults new fields safely', () => {
    const e = normalizeEvaluation({});
    assert.equal(e.askedQuestion, false);
    assert.equal(e.shouldFile, false);
    assert.deepEqual(e.contextFields, { expected: null, actual: null, feature: null, frequency: null });
    assert.deepEqual(e.distinctBugs, []);
    assert.equal(Object.hasOwn(e, 'receipt'), false);
  });

  test('passes through structured contextFields and distinctBugs', () => {
    const e = normalizeEvaluation({
      askedQuestion: true,
      shouldFile: true,
      contextFields: { expected: 'x', actual: 'y', feature: 'z', frequency: 'always' },
      distinctBugs: [{ summary: 'a' }, { summary: 'b' }],
      receipt: { issue: 'i', expected: 'e', actual: 'a', scope: 's', expectedResponse: 'soon' },
    });
    assert.equal(e.contextFields.frequency, 'always');
    assert.equal(e.distinctBugs.length, 2);
    assert.equal(Object.hasOwn(e, 'receipt'), false);
  });

  test('coerces invalid types to safe defaults', () => {
    const e = normalizeEvaluation({ contextFields: 'nope', distinctBugs: 'nope', responseMode: 'bogus' });
    assert.deepEqual(e.contextFields, { expected: null, actual: null, feature: null, frequency: null });
    assert.deepEqual(e.distinctBugs, []);
    assert.equal(e.responseMode, 'ignore');
  });

  test('rejects array inputs for object fields and tolerates null', () => {
    const e = normalizeEvaluation({ contextFields: [], receipt: [] });
    assert.deepEqual(e.contextFields, { expected: null, actual: null, feature: null, frequency: null });
    assert.equal(Object.hasOwn(e, 'receipt'), false);
    assert.doesNotThrow(() => normalizeEvaluation(null));
  });
});

test('string flags cannot resolve or file a report and invalid child summaries are discarded', () => {
  const out = normalizeEvaluation({ resolved: 'false', shouldFile: 'false', distinctBugs: [null, {}, { summary: 'valid' }] });
  assert.equal(out.resolved, false);
  assert.equal(out.shouldFile, false);
  assert.deepEqual(out.distinctBugs, [{ summary: 'valid' }]);
});
