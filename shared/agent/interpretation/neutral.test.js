import test from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_LOOP_CONTRACT } from '../loopContract.js';
import { classifyLocalRequest, isStandaloneGreeting } from '../retrieval/intentRouter.js';
import { continuedRequest } from '../retrieval/continuation.js';
import { actionEvidence, planRequest } from '../search.js';
import { goalCandidate, startGoal } from '../goal.js';
import { interpretedLimits } from './limits.js';
import { readFlag } from './reading.js';

// The words below are what the rules look for. When a family is set to `model`
// and no reading arrives, they must not change anything: silently going back to
// the word lists is the mistake this file guards against.
const names = ['web_search', 'fetch_url', 'phone_use'];
const failed = (family, text) => ({ modes: { [family]: 'model' }, text, ok: false, reason: 'TIMEOUT' });
// The reason names what was taken out of the plan; no decision reads it.
const plan = (text, interpretation) => { const { reason, ...rest } = planRequest({ text, interpretation, messages: [], config: { search: { backend: 'http', endpoint: 'https://search.invalid' } }, capabilities: { executors: names, grants: names } }); return rest; };
const goalFields = (text, interpretation) => { const { original, ...state } = startGoal(text, 'g', [{ role: 'user', content: text }], interpretation); return state; };
const history = [{ role: 'user', content: 'sort my notes' }, { role: 'assistant', content: 'failed' }];

const FAMILIES = {
  intent: { words: ['hello', 'write a poem', 'fix the bug in this function', 'is this contract legal'], decide: (text, reading) => [classifyLocalRequest(text, { interpretation: reading }), isStandaloneGreeting({ text, interpretation: reading })] },
  routing: { words: ['latest news today', 'thanks', 'recommend a cafe near me'], decide: (text, reading) => [plan(text, reading), goalFields(text, reading)] },
  authorization: { words: ['Open Google Maps', 'thanks'], decide: (text, reading) => [plan(text, reading), actionEvidence(plan(text, reading)), interpretedLimits(reading)] },
  continuation: { words: ['retry', 'thanks'], decide: (text, reading) => continuedRequest(text, history, reading) },
  delivery: { words: ['create a.txt', 'delete old.txt', 'thanks'], decide: (text, reading) => [startGoal(text, 'g', [], reading).delivery, goalCandidate(startGoal(text, 'g', [], reading), { reply: 'ok', tools: [] }).evidenceRequired] },
};

for (const [family, { words, decide }] of Object.entries(FAMILIES)) test(`${family}: without a reading the words of the message decide nothing`, () => {
  const distinct = pick => new Set(words.map(text => JSON.stringify(decide(text, pick(text))))).size;
  assert.ok(distinct(() => null) > 1, 'the rules do tell these messages apart');
  assert.equal(distinct(text => failed(family, text)), 1);
  assert.ok(distinct(text => ({ ...failed(family, text), skipped: true })) > 1, 'a connection that is never asked keeps the rules');
});

test('without a reading of the limits the user is asked, and the limits the rules find still hold', () => {
  assert.deepEqual(interpretedLimits(failed('restrictions', 'x')), { networkUnconfirmed: true });
  assert.equal(plan('do not go online', failed('restrictions', 'do not go online')).network.fetchForbidden, true);
});

test('every family has a default of its own, and an open field is never taken for a yes', () => {
  const { families, localFamilies, defaultModes, modes } = AGENT_LOOP_CONTRACT.interpretation;
  assert.deepEqual(Object.keys(defaultModes), [...families, ...localFamilies]);
  assert.ok(Object.values(defaultModes).every(mode => modes.includes(mode)));
  const open = { modes: { routing: 'model' }, ok: true, value: { needsCurrentData: null } };
  assert.deepEqual([readFlag(open, 'routing', 'needsCurrentData'), readFlag(open, 'intent', 'x'), readFlag(null, 'routing', 'needsCurrentData')], [false, null, null]);
});
