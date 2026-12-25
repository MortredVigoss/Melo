import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmTurn, getPendingPermissions, reopenTurnQuestion, resolvePermission, settleTurnQuestion } from './permissions.js';
import { createRequestContext } from '../runtime/requestContext.js';
import { runWithRequestContext } from '../runtime/requestScope.js';
import { createTurnEffects } from '../runtime/turnEffects.js';

function turn(signal) {
  const cards = [], closed = [];
  const context = { ...createRequestContext({ home: '/tmp/melo-confirm-turn', chatId: 'chat' }), turnEffects: createTurnEffects() };
  const ask = (topics, own = signal) => confirmTurn({ topics, toolId: 'image', chatId: 'chat', signal: own, context, sseEmitter: (type, row) => { if (type === 'tool_permission') cards.push(row); else closed.push(row.requestId); } }).then(() => 'ok', error => error.message);
  return { cards, closed, ask, context, answer: (index, granted) => runWithRequestContext(context, () => resolvePermission(cards[index].requestId, granted, 'task')) };
}
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

test('refusing a card about two things refuses the larger one only', async () => {
  const t = turn(), first = t.ask(['network', 'media']), waiting = t.ask(['network']);
  await tick(); assert.equal(t.cards.length, 1);
  await t.answer(0, false);
  assert.match(await first, /does not want media/); await tick();
  assert.deepEqual(t.cards[1].confirm, ['network'], 'who waited for the other question asks it');
  await t.answer(1, true); assert.equal(await waiting, 'ok');
  assert.match(await t.ask(['network', 'media']), /does not want media/); assert.equal(t.cards.length, 2);
  assert.equal(getPendingPermissions().length, 0);
});

test('a refusal that is known, or on its way, opens no second card', async () => {
  const t = turn(), network = t.ask(['network']), both = t.ask(['network', 'media']);
  await tick(); assert.equal(t.cards.length, 1);
  await t.answer(0, false);
  assert.match(await network, /does not want to go online/); assert.match(await both, /does not want to go online/);
  assert.match(await t.ask(['media', 'network']), /does not want to go online/);
  assert.equal(t.cards.length, 1); assert.equal(getPendingPermissions().length, 0);
});

test('stopping one caller releases it alone, and a stopped asker hands its question on', async () => {
  const t = turn(), asker = new AbortController(), other = new AbortController();
  const first = t.ask(['network'], asker.signal), second = t.ask(['network'], other.signal), third = t.ask(['network']);
  await tick(); other.abort(new Error('stopped')); assert.equal(await second, 'stopped'); assert.equal(getPendingPermissions().length, 1);
  asker.abort(new Error('stopped too')); assert.equal(await first, 'stopped too');
  await tick(); assert.equal(t.cards.length, 2); await t.answer(1, true); assert.equal(await third, 'ok');
  assert.equal(await t.ask(['network']), 'ok'); assert.equal(t.cards.length, 2); assert.equal(getPendingPermissions().length, 0);
});

test('new words of the user open an agreed question again, leave a refusal alone, and can answer one themselves', async () => {
  const t = turn(), first = t.ask(['network']);
  await tick(); await reopenTurnQuestion(t.context, 'network'); assert.equal(t.cards.length, 1, 'an open question stays');
  await t.answer(0, true); assert.equal(await first, 'ok'); assert.equal(await t.ask(['network']), 'ok');
  await reopenTurnQuestion(t.context, 'network');
  const again = t.ask(['network']); await tick(); assert.equal(t.cards.length, 2); await t.answer(1, false); assert.match(await again, /does not want/);
  await reopenTurnQuestion(t.context, 'network'); assert.match(await t.ask(['network']), /does not want/); assert.equal(t.cards.length, 2);
  settleTurnQuestion(t.context, 'media'); assert.equal(await t.ask(['media']), 'ok'); assert.equal(t.cards.length, 2);
});
