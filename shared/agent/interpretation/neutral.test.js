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
// and no reading arrives, the rules decide it, and the user is asked before
// anything that a mistake of the rules could make them pay for.
const names = ['web_search', 'fetch_url', 'phone_use'];
const failed = (family, text) => ({ modes: { [family]: 'model' }, text, ok: false, reason: 'TIMEOUT' });
const plan = (text, interpretation) => planRequest({ text, interpretation, messages: [], config: { search: { backend: 'http', endpoint: 'https://search.invalid' } }, capabilities: { executors: names, grants: names } });
const goalFields = (text, interpretation) => { const { original, ...state } = startGoal(text, 'g', [{ role: 'user', content: text }], interpretation); return state; };
const history = [{ role: 'user', content: 'sort my notes' }, { role: 'assistant', content: 'failed' }];

const FAMILIES = {
  intent: { words: ['hello', 'write a poem', 'fix the bug in this function', 'is this contract legal'], decide: (text, reading) => [classifyLocalRequest(text, { interpretation: reading }), isStandaloneGreeting({ text, interpretation: reading })] },
  routing: { words: ['latest news today', 'thanks', 'recommend a cafe near me'], decide: (text, reading) => [plan(text, reading), goalFields(text, reading)] },
  continuation: { words: ['retry', 'thanks'], decide: (text, reading) => continuedRequest(text, history, reading) },
  delivery: { words: ['create a.txt', 'delete old.txt', 'thanks'], decide: (text, reading) => [startGoal(text, 'g', [], reading).delivery, goalCandidate(startGoal(text, 'g', [], reading), { reply: 'ok', tools: [] }).evidenceRequired] },
};

for (const [family, { words, decide }] of Object.entries(FAMILIES)) test(`${family}: without a reading the rules decide, exactly as while the switch says rules`, () => {
  assert.ok(new Set(words.map(text => JSON.stringify(decide(text, null)))).size > 1, 'the rules do tell these messages apart');
  for (const text of words) for (const reading of [failed(family, text), { ...failed(family, text), skipped: true }]) assert.deepEqual(decide(text, reading), decide(text, null), text);
});

test('authorization: without a reading the plan of the rules stands, and the user is asked before a device or a picture service is used', () => {
  for (const text of ['Open Google Maps', 'thanks']) {
    const { deviceUnconfirmed, ...missing } = plan(text, failed('authorization', text));
    assert.deepEqual(missing, plan(text, null), text); assert.equal(deviceUnconfirmed, true);
    assert.deepEqual([actionEvidence({ ...missing, deviceUnconfirmed }).ok, actionEvidence({ ...missing, deviceUnconfirmed }).confirm], [false, true], 'also when the rules planned device work');
    assert.deepEqual(interpretedLimits(failed('authorization', text)), { mediaUnconfirmed: true });
    assert.deepEqual(plan(text, { ...failed('authorization', text), skipped: true }), plan(text, null), 'a connection that is never asked keeps the rules without a question');
  }
  // Nor does opening a media link, or guidance to a place, slip past the question.
  for (const route of [{ mediaHandoffRequested: true }, { route: 'http-search', research: { navigate: true } }]) assert.equal(actionEvidence({ ...route, deviceUnconfirmed: true }, ['https://example.com/a'], true).confirm, true);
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
