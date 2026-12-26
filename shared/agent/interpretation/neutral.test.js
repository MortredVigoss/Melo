import test from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_LOOP_CONTRACT } from '../loopContract.js';
import { isStandaloneGreeting } from '../greeting.js';
import { continuedRequest } from '../retrieval/continuation.js';
import { planRequest } from '../search.js';
import { startGoal } from '../goal.js';
import { interpretedLimits } from './limits.js';
import { readFlag } from './reading.js';

// A family that is set to `model` and got no reading is left to the answering model, like one that nobody
// reads separately. What could cost the user something is asked first.
const names = ['web_search', 'fetch_url', 'phone_use'], families = AGENT_LOOP_CONTRACT.interpretation.families;
const failed = text => ({ modes: Object.fromEntries(families.map(family => [family, 'model'])), text, ok: false, reason: 'TIMEOUT' });
const plan = (text, interpretation) => planRequest({ text, interpretation, messages: [], config: { search: { backend: 'http', endpoint: 'https://search.invalid' } }, capabilities: { executors: names, grants: names } });
const history = [{ role: 'user', content: 'sort my notes' }, { role: 'assistant', content: 'failed' }];

test('without a reading no decision is taken from the words of a message', () => {
  for (const text of ['retry', 'latest news today', 'do not go online', 'Open Google Maps', 'create a.txt', 'is this contract legal']) for (const reading of [null, failed(text), { ...failed(text), skipped: true }]) {
    assert.deepEqual(plan(text, reading), plan('x', null), text);
    assert.equal(continuedRequest(text, history, reading), null, text);
    const goal = startGoal(text, 'g', history, reading);
    assert.deepEqual([goal.original, goal.delivery, goal.highRisk], [text, undefined, undefined], text);
  }
  assert.deepEqual([isStandaloneGreeting({ text: 'hello' }), isStandaloneGreeting({ text: 'hello', interpretation: failed('hello') }), isStandaloneGreeting({ text: 'hello, open my notes' })], [true, true, false], 'a greeting is recognized only as a whole message');
});

test('the user is asked before a tool goes online or makes media when a reading was due and did not arrive', () => {
  assert.deepEqual(interpretedLimits(failed('x')), { networkUnconfirmed: true, mediaUnconfirmed: true });
  for (const reading of [null, { ...failed('x'), skipped: true }]) assert.deepEqual(interpretedLimits(reading), {});
});

test('every family has a default of its own, and an open field is never taken for a yes', () => {
  const { families, localFamilies, defaultModes, modes } = AGENT_LOOP_CONTRACT.interpretation;
  assert.deepEqual(Object.keys(defaultModes), [...families, ...localFamilies]);
  assert.ok(Object.values(defaultModes).every(mode => modes.includes(mode)));
  const open = { modes: { routing: 'model' }, ok: true, value: { needsCurrentData: null } };
  assert.deepEqual([readFlag(open, 'routing', 'needsCurrentData'), readFlag(open, 'intent', 'x'), readFlag(null, 'routing', 'needsCurrentData')], [false, null, null]);
});
