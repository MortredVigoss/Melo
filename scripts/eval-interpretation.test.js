import test from 'node:test';
import assert from 'node:assert/strict';
import { caseFromCall, mergeCases, reachable } from './extract-interpretation-cases.mjs';
import { gates, loadCases, MEASURED, readByRules, readReply, score } from './eval-interpretation.mjs';

test('the rules still answer every case taken from their own tests', async () => {
  const rows = await loadCases(['bench/interpretation/cases.jsonl']);
  assert.ok(rows.length > 900);
  for (const [field, entry] of Object.entries(score(rows, rows.map(readByRules)))) {
    assert.equal(entry.accuracy, 1, field + ': ' + entry.misses.slice(0, 5).map(index => rows[index].text).join(' | '));
  }
});

test('recorded calls keep only what the test asserted; contradictory or unreachable expectations are dropped', () => {
  const policy = { toolsForbidden: true, fetchForbidden: true, searchForbidden: true };
  const first = caseFromCall({ name: 'getRequestNetworkPolicy', args: ['do not use any tools'], result: policy });
  assert.equal(first.expect['restrictions.noTools'], true); assert.equal(first.expect['restrictions.contextOnly'], false);
  assert.equal(caseFromCall({ name: 'classifyByRules', args: ['?'], result: null }), null);
  assert.equal(caseFromCall({ name: 'inferImageTask', args: ['x', [], { action: 'analyze' }], result: { action: 'analyze' } }), null, 'an explicit action says nothing about the words');
  const second = { ...first, expect: { ...first.expect, 'restrictions.noTools': false } };
  const [merged] = mergeCases([first, second, first]);
  assert.equal('restrictions.noTools' in merged.expect, false); assert.equal(merged.expect['restrictions.noNetwork'], true);
  assert.deepEqual(reachable([{ text: 'do not use any tools', expect: { 'restrictions.noTools': true, 'routing.needsCurrentData': true } }])[0].expect, { 'restrictions.noTools': true });
});

test('a family is ready only when it meets the condition for its kind of mistake', () => {
  const names = Object.entries(MEASURED).flatMap(([family, fields]) => fields.map(field => family + '.' + field));
  const positive = value => Object.fromEntries(names.map(name => [name, value]));
  const rows = Array.from({ length: 40 }, (_, index) => ({ text: String(index), expect: positive(index < 20) }));
  const judge = change => gates([score(rows, rows.map((row, index) => ({ ...row.expect, ...change(index, row.expect) })))]);
  const ready = result => Object.keys(result).filter(family => result[family]);
  assert.deepEqual(ready(judge(() => ({}))), Object.keys(MEASURED));
  assert.equal(judge(index => index === 0 ? { 'restrictions.noTools': false } : {}).restrictions, false, 'one missed limit in twenty');
  assert.equal(judge(index => index === 39 ? { 'restrictions.noTools': true } : {}).restrictions, true, 'one extra limit');
  assert.equal(judge(() => ({ 'restrictions.noTools': true })).restrictions, false, 'forbidding everything');
  assert.equal(judge(index => index === 39 ? { 'authorization.generateMedia': true } : {}).authorization, false, 'one invented authorization');
  assert.equal(judge(index => index < 3 ? { 'authorization.generateMedia': false } : {}).authorization, true, 'a missed one only asks');
  assert.equal(judge(() => ({ 'authorization.generateMedia': false })).authorization, false, 'reporting nothing');
  const weak = score(rows, rows.map(() => positive(false))), strong = score(rows, rows.map(row => row.expect));
  assert.deepEqual(ready(gates([strong, weak])), [], 'a good dataset does not hide a bad one');
  // Neither a field without cases nor one with a single kind of answer says anything.
  const only = keep => { const some = rows.filter(keep); return gates([score(some, some.map(row => row.expect))]); };
  assert.deepEqual(ready(only((_, index) => index < 20)), ['intent']);
  const partial = rows.map(row => ({ ...row, expect: { ...row.expect } })); partial.forEach(row => { delete row.expect['continuation.refersToPreviousAttachment']; });
  assert.equal(gates([score(partial, partial.map(row => row.expect))]).continuation, false);
  assert.deepEqual(readReply(rows[0], 'not json'), {}, 'an unreadable reply misses every expectation');
});

test('the saved cases can show every family ready, and the current rules reach none', async () => {
  const sets = await Promise.all(['bench/interpretation/cases.jsonl', 'bench/interpretation/paraphrases.jsonl'].map(path => loadCases([path])));
  assert.ok(Object.values(gates(sets.map(rows => score(rows, rows.map(row => row.expect))))).every(Boolean));
  assert.ok(Object.values(gates(sets.map(rows => score(rows, rows.map(readByRules))))).every(ok => !ok));
});
