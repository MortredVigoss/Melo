import test from 'node:test';
import assert from 'node:assert/strict';
import { continuedRequest } from '../retrieval/continuation.js';
import { planRequest } from '../search.js';
import { startGoal } from '../goal.js';
import { completionKind } from '../completion.js';
import { initialTurnPolicy } from '../turnAccess.js';
import { parseInterpretation } from './parse.js';

const user = (content, metadata) => ({ role: 'user', content, ...(metadata ? { metadata } : {}) });
const bot = content => ({ role: 'assistant', content });
function reading(text, fields = {}, family = 'continuation', messages = []) {
  const raw = { taskType: 'factual', risk: 'normal', restrictions: [], requestedEffects: [], needsCurrentData: false, continuesPrevious: false, replyLanguage: 'de', refersToPreviousAttachment: false, linksToRead: [], ...fields };
  return { modes: { [family]: 'model' }, text, ...parseInterpretation(JSON.stringify(raw), { text, messages }) };
}
const goesOn = text => reading(text, { continuesPrevious: true });

test('a message that resumes a task in any language stands for that task', () => {
  const history = [user('Schreibe einen Bericht über Wale'), bot('Soll ich?')];
  assert.equal(continuedRequest('ja, bitte', history), null);
  assert.equal(continuedRequest('ja, bitte', history, goesOn('ja, bitte')).task, 'Schreibe einen Bericht über Wale\nja, bitte');
  assert.equal(startGoal('ja, bitte', 'g', [...history, user('ja, bitte')], goesOn('ja, bitte')).original, 'Schreibe einen Bericht über Wale\nja, bitte');
  const plan = planRequest({ text: 'ja, bitte', messages: history, interpretation: goesOn('ja, bitte') });
  assert.deepEqual([plan.continuation, plan.resolvedGoal], ['explicit-retry', 'Schreibe einen Bericht über Wale\nja, bitte']);
  // Repeated in turn, it still finds the task itself.
  const longer = [...history, user('ja, bitte', { resumesTask: true }), bot('Fehler')];
  assert.equal(continuedRequest('weiter', longer, goesOn('weiter')).task, 'Schreibe einen Bericht über Wale\nja, bitte\nweiter');
  assert.equal(continuedRequest('weiter', [], goesOn('weiter')), null);
});

test('other words, another switch or a missing reading leave it to the rules', () => {
  const history = [user('find brunch places')];
  for (const interpretation of [null, goesOn('something else'), { ...goesOn('retry'), modes: { continuation: 'shadow' } }]) {
    assert.deepEqual(continuedRequest('retry', history, interpretation), continuedRequest('retry', history));
    assert.equal(continuedRequest('ja', history, interpretation), null);
  }
  for (const missing of [{ text: 'retry', reason: 'TIMEOUT' }, { reason: 'OTHER_MESSAGE' }]) assert.deepEqual(continuedRequest('retry', history, { modes: { continuation: 'model' }, ok: false, ...missing }), continuedRequest('retry', history));
  assert.equal(continuedRequest('retry', history, { ...goesOn('retry'), value: { ...goesOn('retry').value, continuesPrevious: null } }), null, 'an open field resumes nothing');
  assert.equal(continuedRequest('continue the story about the cat', history, reading('continue the story about the cat')), null);
  assert.equal(continuedRequest('ja', [user('x'.repeat(12_000))], goesOn('ja')), null, 'the length limit stays');
  assert.equal(continuedRequest('ja', [user('find brunch'), user('cancel')], goesOn('ja')), null, 'a cancelled task stays cancelled');
  const paint = [user('draw a picture of a lighthouse')];
  const stop = { ...reading('stop', { continuesPrevious: true, requestedEffects: [{ kind: 'generate_media', medium: 'image', target: 'draw a picture of a lighthouse', confidence: 0.99 }] }, 'continuation', paint) };
  assert.equal(continuedRequest('stop', paint, stop), null, 'a cancellation resumes nothing');
  assert.deepEqual(stop.value.effects.map(row => row.verified), [false], 'and carries no authorization over');
  const limited = [user('do not go online, tidy my notes')], on = reading('stop asking and go ahead', { continuesPrevious: true, restrictions: [{ limit: 'noNetwork', quote: 'do not go online', standing: false }] }, 'restrictions', limited);
  assert.equal(initialTurnPolicy(on.text, limited, on).fetchForbidden, true, 'the limits of the task stay all the same');
});

test('limits of a task hold whoever finds that it is resumed', () => {
  const history = [user('do not go online, summarize my notes')];
  assert.equal(initialTurnPolicy('ja', history).fetchForbidden, false);
  assert.equal(initialTurnPolicy('ja', history, goesOn('ja')).fetchForbidden, true);
  const fresh = reading('retry');
  assert.equal(initialTurnPolicy('retry', history, fresh).fetchForbidden, true);
  assert.equal(planRequest({ text: 'retry', messages: history, interpretation: fresh, config: {}, capabilities: { executors: ['fetch_url'], grants: ['fetch_url'] } }).availableTools.includes('fetch_url'), false);
  assert.deepEqual(initialTurnPolicy('hello', history, reading('hello')), initialTurnPolicy('hello', history));
});

const wrote = (path, operation = 'write', id = 'a') => ({ id, type: 'tool', name: 'file_' + operation, ok: true, executed: true, effect: 'write', text: 'done', binding: { operation, target: path } });
const asks = (text, ...effects) => reading(text, { requestedEffects: effects.map(([kind, target = text]) => ({ kind, target, confidence: 0.95, medium: 'none', revises: false })) }, 'delivery');
const delivered = (goal, interpretation, rows) => { const state = startGoal(goal, 'g', [], interpretation); return goalEvidence(goal, rows, undefined, goalDelivery(state)); };

test('only what a complete reading of the whole goal says is wanted is demanded', () => {
  const goal = 'leg mir einen Kalendereintrag an', asks = (text, ...effects) => reading(text, { requestedEffects: effects.map(([kind, target = text]) => ({ kind, target, confidence: 0.95, medium: 'none', revises: false })) }, 'delivery');
  const wanted = (text, interpretation, history = []) => startGoal(text, 'g', history, interpretation).delivery;
  assert.deepEqual(wanted(goal, asks(goal, ['write'])), { requested: ['write'] });
  assert.deepEqual(wanted('why does the script delete old.txt', asks('why does the script delete old.txt')), { requested: [] });
  assert.deepEqual(wanted(goal, asks(goal, ['write', 'words nobody wrote'])), { requested: [] }, 'an unproven request');
  assert.deepEqual(wanted(goal, asks(goal, ['generate_media'])), { requested: [] }, 'a picture is shown with the answer and leaves no receipt of its own');
  const long = goal + ' ' + 'x'.repeat(20_000);
  assert.deepEqual(wanted(long, asks(long, ['write'])), { requested: [] }, 'a message that was cut');
  // The goal then holds words of an earlier message that were not read.
  const history = [user('Schreib einen Bericht'), user('continue')], next = reading('continue', { continuesPrevious: true }, 'delivery', history);
  assert.equal(wanted('continue', next, history), undefined);
  const kind = interpretation => completionKind({ task: startGoal(goal, 'g', [], interpretation) });
  assert.deepEqual([kind(null), kind(asks(goal, ['write']))], ['answer', 'action']);
});
