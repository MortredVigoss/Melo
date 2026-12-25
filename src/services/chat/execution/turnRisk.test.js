import test from 'node:test';
import assert from 'node:assert/strict';
import { runtimeMessage } from '../../../../shared/agent/runtimeMessages.js';
import { createTurnRisk, offersRiskTool, raisedRiskNotice, turnRequiresVerification } from './turnRisk.js';

const risk = (options = {}) => {
  const events = []; let saves = 0;
  return { events, saves: () => saves, risk: createTurnRisk({ sseEmitter: (type, value) => events.push({ type, ...value }), save: async () => { saves++; }, ...options }) };
};

test('the risk of a turn only rises, is shown and saved once, and grants nothing', async () => {
  const h = risk();
  await h.risk.start({ riskLevel: 'normal' }, 'hello');
  assert.deepEqual([h.risk.level, h.events.length, h.saves()], ['normal', 0, 0]);
  assert.equal(turnRequiresVerification(h, { classification: { taskType: 'creative', riskLevel: 'normal' } }), false);
  assert.equal(await h.risk.raise('lead', '  A finding shows it.  '), true);
  assert.equal(await h.risk.raise('check'), false);
  await h.risk.start({ riskLevel: 'normal' }, 'hello');
  assert.deepEqual([h.risk.level, h.events.map(row => [row.type, row.messageId, row.output]), h.saves()], ['high', [['execution_event', 'stage.risk', 'A finding shows it.']], 1]);
  assert.equal(turnRequiresVerification(h, { classification: { taskType: 'creative', riskLevel: 'normal' } }), true);
  assert.deepEqual(Object.keys(h.risk), ['level', 'start', 'raise']);
});

test('a message that shows its risk needs no note, one that takes it from its topic does', async () => {
  const own = risk(), topic = risk(), read = risk();
  await own.risk.start({ riskLevel: 'high' }, 'is this contract valid');
  await topic.risk.start({ riskLevel: 'high', riskFromTopic: true }, 'and then?');
  await read.risk.start({ riskLevel: 'high' }, 'words no rule knows');
  assert.deepEqual([own, topic, read].map(h => [h.risk.level, h.saves(), h.events[0]?.outputMessageId]), [['high', 0, undefined], ['high', 1, 'output.riskTopic'], ['high', 1, 'output.riskMessage']]);
});

test('a risk that cannot be saved still holds for the turn', async t => {
  t.mock.method(console, 'warn', () => {});
  const h = risk({ save: async () => { throw new Error('disk full'); } });
  assert.equal(await h.risk.raise('supplement'), true);
  assert.deepEqual([h.risk.level, h.events[0].outputMessageId, console.warn.mock.callCount()], ['high', 'output.riskSupplement', 1]);
});

test('every note exists in every language, and a small window gets no further tool', () => {
  for (const id of ['stage.risk', 'output.riskTopic', 'output.riskMessage', 'output.riskTask', 'output.riskSupplement', 'output.riskCheck']) for (const locale of ['zh', 'en', 'ja', 'ko', 'es']) assert.notEqual(runtimeMessage(id, locale), id, `${id} ${locale}`);
  assert.match(raisedRiskNotice(), /no permission/);
  assert.deepEqual([{ risk: { level: 'normal' }, contextBudget: { totalTokens: 60000 } }, { risk: { level: 'normal' }, contextBudget: { totalTokens: 24000 } }, { risk: { level: 'high' } }, {}].map(offersRiskTool), [true, false, false, false]);
});
