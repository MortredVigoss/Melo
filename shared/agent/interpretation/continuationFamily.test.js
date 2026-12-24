import test from 'node:test';
import assert from 'node:assert/strict';
import { continuedRequest } from '../retrieval/continuation.js';
import { planRequest } from '../search.js';
import { amendGoal, goalCandidate, reviewGoal, startGoal } from '../goal.js';
import { completionKind, completionReceipt } from '../completion.js';
import { goalEvidence, goalDelivery } from '../goal.js';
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

test('other words or another switch leave it to the rules; a missing reading resumes nothing', () => {
  const history = [user('find brunch places')];
  for (const interpretation of [null, goesOn('something else'), { ...goesOn('retry'), modes: { continuation: 'shadow' } }]) {
    assert.deepEqual(continuedRequest('retry', history, interpretation), continuedRequest('retry', history));
    assert.equal(continuedRequest('ja', history, interpretation), null);
  }
  for (const missing of [{ text: 'retry', reason: 'TIMEOUT' }, { reason: 'OTHER_MESSAGE' }]) assert.equal(continuedRequest('retry', history, { modes: { continuation: 'model' }, ok: false, ...missing }), null);
  assert.equal(continuedRequest('retry', history, { ...goesOn('retry'), value: { ...goesOn('retry').value, continuesPrevious: null } }), null, 'an open field resumes nothing either');
  assert.ok(continuedRequest('retry', history, { modes: { continuation: 'model' }, text: 'retry', ok: false, skipped: true }), 'a connection that is never asked keeps the rules');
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

test('a verb that asks for nothing demands nothing; what is forbidden stays forbidden', () => {
  const talk = 'why does the script delete old.txt';
  assert.equal(delivered(talk, null, []).requiresFiles, true); assert.equal(delivered(talk, asks(talk), []).requiresFiles, false);
  const keep = 'create a.txt but do not delete b.txt';
  assert.equal(delivered(keep, asks(keep, ['write', 'create a.txt']), [wrote('a.txt'), wrote('b.txt', 'delete', 'b')]).filesSatisfied(), false);
  const goal = startGoal(talk, 'g', [], asks(talk));
  assert.equal(goalDelivery(amendGoal(goal, 'and now delete it')), null, 'an amendment is read by the rules');
});

test('files the user named need their receipts when the reading confirms the work; one that proves nothing demands none', () => {
  const goal = 'create a.txt and b.txt', both = [wrote('a.txt'), wrote('b.txt', 'write', 'b')];
  for (const interpretation of [null, asks(goal, ['write']), asks(goal, ['edit']), asks(goal, ['write', 'create a.txt'], ['write', 'and also b.txt'])]) {
    assert.equal(delivered(goal, interpretation, both.slice(0, 1)).filesSatisfied(), false); assert.equal(delivered(goal, interpretation, both).filesSatisfied(), true);
  }
  const open = { kinds: [], requested: [], unread: true }, missing = { modes: { delivery: 'model' }, text: goal, ok: false, reason: 'TIMEOUT' };
  for (const other of [missing, asks(goal, ['write', 'words nobody wrote']), asks(goal, ['make']), reading(goal, { requestedEffects: [{ kind: 'write', target: goal, confidence: 0.95 }], restrictions: [{ limit: 'writeFiles', quote: 'words nobody wrote', standing: false }] }, 'delivery')])
    assert.deepEqual(startGoal(goal, 'g', [], other).delivery, open, 'an unreadable or denied request proves nothing');
  assert.equal(delivered(goal, missing, []).requiresFiles, false);
  const keep = goal + ' but do not delete c.txt';
  assert.equal(delivered(keep, { ...missing, text: keep }, [wrote('c.txt', 'delete', 'c')]).filesSatisfied(), false, 'what is forbidden stays forbidden');
  // The goal then holds words of an earlier message that were not read.
  for (const [text, fields] of [['continue', {}], ['retry, and also delete old.txt', { requestedEffects: [{ kind: 'delete', target: 'delete old.txt', confidence: 0.95 }] }]]) for (const continuesPrevious of [true, false]) {
    const history = [user(goal)], read = reading(text, { ...fields, continuesPrevious }, 'delivery', history);
    assert.equal(startGoal(text, 'g', [...history, user(text)], read).delivery, undefined);
  }
  const long = goal + ' '.repeat(1) + 'x'.repeat(20_000);
  assert.deepEqual(startGoal(long, 'g', [], asks(long)).delivery, open, 'a message that was cut proves nothing');
  // A long conversation leaves this message complete.
  const chat = Array.from({ length: 30 }, (_, i) => user('earlier ' + i));
  assert.deepEqual(startGoal('why does it delete old.txt', 'g', chat, reading('why does it delete old.txt', {}, 'delivery', chat)).delivery, { kinds: [], requested: [] });
});

test('a file that is only read is never demanded as a result', () => {
  const goal = 'Schreib eine Zusammenfassung von notes.txt', interpretation = asks(goal, ['write']);
  assert.equal(delivered(goal, interpretation, [wrote('zusammenfassung.md')]).filesSatisfied(), true);
});

test('a report of work that no tool did is sent back once', () => {
  const goal = 'leg mir einen Kalendereintrag an', wanted = asks(goal, ['write']), seen = { id: 'e', type: 'source', name: 'fetch_url', ok: true, executed: true, reading: 'extracted', effect: 'read', text: 'open 9 to 5' };
  const check = (state, rows) => goalCandidate(state, { reply: 'Fertig', observations: rows, tools: ['calendar_create_event'], roundsLeft: 4, context: { messages: [user(goal)] } });
  const verdict = (kind, evidenceIds, extra) => JSON.stringify({ decision: 'complete', turnKind: 'task', reasonType: 'fulfilled', reason: 'ok', requirements: [{ text: 'Eintrag', kind, status: 'met', evidenceIds }], ...extra });
  const review = (interpretation, rows, raw) => reviewGoal(check(startGoal(goal, 'g', [user(goal)], interpretation), rows), raw, rows);
  const fact = verdict('external_fact', ['e']), first = review(wanted, [seen], fact);
  assert.deepEqual([review(null, [seen], fact).decision, first.decision, first.askedToAct], ['complete', 'continue', true]);
  assert.match(first.feedback, /No tool has carried out/);
  assert.equal(reviewGoal(check(first, [seen, { ...seen, id: 'f' }]), fact, [seen, { ...seen, id: 'f' }]).decision, 'complete', 'the check decides whether anything was left to do');
  assert.equal(review(asks(goal, ['operate_device']), [seen], fact).decision, 'complete', 'looking can be all that was asked');
  for (const done of [{ name: 'calendar_create_event', effect: 'write' }, { name: 'bash', effect: 'unknown' }, { name: 'bash', effect: 'compute' }]) {
    const rows = [{ id: 'd', type: 'tool', ok: true, executed: true, text: 'created', ...done }, seen];
    assert.equal(review(wanted, rows, fact).decision, 'complete', 'the check may cite the read that verified it');
  }
  const refused = { id: 'x', type: 'tool', name: 'mail_send', effect: 'write', ok: false, executed: false, text: 'denied' };
  assert.equal(review(wanted, [refused, seen], fact).decision, 'complete', 'a refused or uncertain attempt is not asked for again');
  assert.deepEqual([first.corrections, first.sentBack, check(first, [seen]).phase], [0, undefined, 'checking'], 'the same answer is checked again and costs no correction');
  // An answer that is itself the result, or a wish no tool serves, is not withheld.
  const own = verdict('response', [], { reasonType: 'self_contained' }), again = review(wanted, [], own);
  assert.equal(again.decision, 'continue'); assert.equal(reviewGoal(check(again, []), own, []).decision, 'deliver');
  const kind = interpretation => completionKind({ goal, plan: { route: 'none' }, task: startGoal(goal, 'g', [], interpretation) });
  assert.deepEqual([kind(null), kind(wanted)], ['answer', 'action']);
  assert.equal(completionReceipt({ goal, reply: 'x', task: { ...startGoal(goal, 'g', [], wanted), decision: 'partial' } }).outcome, 'blocked');
  // A picture is shown with the answer and leaves no receipt of its own.
  assert.deepEqual(startGoal(goal, 'g', [], asks(goal, ['generate_media'])).delivery, { kinds: ['generate_media'], requested: [] });
});

test('the short translation shortcut holds only where nothing is to be carried out', () => {
  const goal = 'Translate “小船” into English.', candidate = interpretation => goalCandidate(startGoal(goal, 'g', [user(goal)], interpretation), { reply: 'Small boat.', context: { messages: [user(goal)] }, tools: ['file_read'] });
  for (const interpretation of [null, asks(goal)]) assert.equal(candidate(interpretation).reason, 'SELF_CONTAINED_ANSWER');
  for (const interpretation of [asks(goal, ['send', 'into English']), { modes: { delivery: 'model' }, text: goal, ok: false }]) assert.equal(candidate(interpretation).phase, 'checking');
});
