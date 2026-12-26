import test from 'node:test';
import assert from 'node:assert/strict';
import { continuedRequest } from '../retrieval/continuation.js';
import { planRequest } from '../search.js';
import { startGoal } from '../goal.js';
import { completionKind } from '../completion.js';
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
  assert.equal(plan.resolvedGoal, 'Schreibe einen Bericht über Wale\nja, bitte'); assert.match(plan.instructions, /resumes this earlier task/);
  // Repeated in turn, it still finds the task itself.
  const longer = [...history, user('ja, bitte', { resumesTask: true }), bot('Fehler')];
  assert.equal(continuedRequest('weiter', longer, goesOn('weiter')).task, 'Schreibe einen Bericht über Wale\nja, bitte\nweiter');
  assert.equal(continuedRequest('weiter', [], goesOn('weiter')), null);
});

test('without a reading of this very message nothing is resumed here; the answering model sees the conversation', () => {
  const history = [user('find brunch places')];
  for (const interpretation of [null, goesOn('something else'), { ...goesOn('retry'), modes: { continuation: 'rules' } }, reading('retry'), { modes: { continuation: 'model' }, ok: false, text: 'retry', reason: 'TIMEOUT' },
    { ...goesOn('retry'), value: { ...goesOn('retry').value, continuesPrevious: null } }]) {
    assert.equal(continuedRequest('retry', history, interpretation), null);
    assert.equal(startGoal('retry', 'g', history, interpretation).original, 'retry');
  }
  assert.equal(continuedRequest('ja', [user('x'.repeat(12_000))], goesOn('ja')), null, 'the length limit stays');
});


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
  const history = [user('Schreib einen Bericht'), user('continue')], next = { ...reading('continue', { continuesPrevious: true }, 'delivery', history), modes: { delivery: 'model', continuation: 'model' } };
  assert.equal(wanted('continue', next, history), undefined);
  const kind = interpretation => completionKind({ task: startGoal(goal, 'g', [], interpretation) });
  assert.deepEqual([kind(null), kind(asks(goal, ['write']))], ['answer', 'action']);
});
