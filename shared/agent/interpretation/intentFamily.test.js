import test from 'node:test';
import assert from 'node:assert/strict';
import { familyReading, readingMissing } from './reading.js';
import { isStandaloneGreeting } from '../greeting.js';
import { evaluate } from '../index.js';
import { startGoal, goalCandidate } from '../goal.js';

const value = (overrides = {}) => ({ taskType: 'casual', risk: 'normal', continuesPrevious: false, replyLanguage: 'es', effects: [], restrictions: { sources: [] }, needsCurrentData: false, ...overrides });
const read = (overrides, modes = { intent: 'model' }) => ({ modes, ok: true, value: value(overrides) });

test('a family reads the interpretation only in model mode and only when there is one', () => {
  assert.equal(familyReading(read(), 'intent').taskType, 'casual');
  for (const reading of [null, undefined, {}, read({}, { intent: 'rules' }), read({}, { routing: 'model' }), { modes: { intent: 'model' }, ok: false, reason: 'TIMEOUT' }]) assert.equal(familyReading(reading, 'intent'), null);
  assert.equal(readingMissing({ modes: { intent: 'model' }, ok: false }, 'intent'), true);
  for (const reading of [null, read(), { modes: { intent: 'rules' }, ok: false }]) assert.equal(readingMissing(reading, 'intent'), false);
});

test('only a conversation that opens with nothing but a greeting takes the short path', () => {
  for (const text of ['你好', 'hello', 'Hi!', '谢谢']) assert.equal(isStandaloneGreeting({ text }), true, text);
  for (const text of ['你好，帮我查天气', 'hello world program', '胸口闷', '']) assert.equal(isStandaloneGreeting({ text }), false, text);
  const opening = { role: 'user', content: '你好' };
  assert.equal(isStandaloneGreeting({ text: '你好', messages: [opening] }), true);
  assert.equal(isStandaloneGreeting({ text: '你好', messages: [{ ...opening, attachments: [{}] }] }), false);
  assert.equal(isStandaloneGreeting({ text: '你好', compactSummary: 'earlier' }), false);
  assert.equal(isStandaloneGreeting({ text: '好', messages: [{ role: 'assistant', content: 'shall I?' }, { role: 'user', content: '好' }] }), false, 'an answer inside a conversation keeps its context');
});

test('a fixed reply language outranks the interpretation, which outranks the word lists', () => {
  const locale = (chat, fields, replyLanguage = 'ja') => evaluate({ version: 1, op: 'locale', chat, text: 'please explain this', interpretation: { ...read({ replyLanguage }), text: 'please explain this' }, ...fields }).value;
  assert.deepEqual([locale({}), locale({}, { agentLanguage: 'ko' }), locale({ replyLanguage: 'es' }), locale({}, {}, null)], ['ja', 'ko', 'es', 'en']);
});

test('a risk that a reading of the message or the answer itself names sends the answer to its reviewer', () => {
  const phase = (reply, interpretation) => goalCandidate(startGoal('Darf ich das zusammen nehmen', 'g', [], interpretation), { reply, tools: [] }).phase;
  assert.deepEqual([phase('ok'), phase('ok', read({ taskType: 'factual', risk: 'high' })), phase('ok\n[HIGH RISK: Wechselwirkung]')], ['finished', 'checking', 'checking']);
});
