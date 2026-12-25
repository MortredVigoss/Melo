import test from 'node:test';
import assert from 'node:assert/strict';
import { familyReading, readingMissing } from './reading.js';
import { classifyLocalRequest, intentOperation, isStandaloneGreeting } from '../retrieval/intentRouter.js';
import { evaluate } from '../index.js';
import { startGoal, goalCandidate, amendGoal } from '../goal.js';

const value = (overrides = {}) => ({ taskType: 'casual', risk: 'normal', continuesPrevious: false, replyLanguage: 'es', effects: [], restrictions: { sources: [] }, needsCurrentData: false, ...overrides });
const read = (overrides, modes = { intent: 'model' }) => ({ modes, ok: true, value: value(overrides) });

test('a family reads the interpretation only in model mode and only when there is one', () => {
  assert.equal(familyReading(read(), 'intent').taskType, 'casual');
  for (const reading of [null, undefined, {}, read({}, { intent: 'shadow' }), read({}, { routing: 'model' }), { modes: { intent: 'model' }, ok: false, reason: 'TIMEOUT' }]) assert.equal(familyReading(reading, 'intent'), null);
  assert.equal(readingMissing({ modes: { intent: 'model' }, ok: false }, 'intent'), true);
  for (const reading of [null, read(), { modes: { intent: 'shadow' }, ok: false }]) assert.equal(readingMissing(reading, 'intent'), false);
});

test('task type and risk follow the interpretation, whatever the words are; an open field is an ordinary question', () => {
  const text = 'Schreib mir ein Gedicht';
  assert.deepEqual(classifyLocalRequest(text, { interpretation: read({ taskType: 'creative' }) }), { taskType: 'creative', riskLevel: 'normal' });
  assert.deepEqual(classifyLocalRequest(text, { interpretation: read({ taskType: 'high-stakes', risk: 'normal' }) }), { taskType: 'high-stakes', riskLevel: 'high' });
  assert.equal(classifyLocalRequest(text, { interpretation: read({ taskType: 'coding', risk: 'high' }) }).riskLevel, 'high');
  const contextMessages = [{ role: 'user', content: '合同纠纷怎么处理' }, { role: 'user', content: '继续' }];
  for (const continuesPrevious of [true, null]) assert.equal(classifyLocalRequest('继续', { contextMessages, interpretation: read({ continuesPrevious }) }).riskLevel, 'high', 'a resumed task keeps its risk');
  // The reading calls every message that wants something more "not a continuation". The topic decides what the risk covers.
  assert.equal(classifyLocalRequest('继续', { contextMessages, interpretation: read({ continuesPrevious: false }) }).riskLevel, 'high');
  const elsewhere = '帮我推荐几本适合周末读的科幻小说';
  assert.equal(classifyLocalRequest(elsewhere, { contextMessages: [contextMessages[0], { role: 'user', content: elsewhere }], interpretation: read({ continuesPrevious: false }) }).riskLevel, 'normal');
  const rules = classifyLocalRequest(text);
  assert.deepEqual(classifyLocalRequest(text, { interpretation: read({}, { intent: 'shadow' }) }), rules);
  const ordinary = { taskType: 'factual', riskLevel: 'normal' }, missing = { modes: { intent: 'model' }, ok: false };
  assert.deepEqual(classifyLocalRequest('write a poem', { interpretation: read({ taskType: null }) }), ordinary);
  assert.deepEqual(classifyLocalRequest('write a poem', { interpretation: missing }), classifyLocalRequest('write a poem'));
  assert.equal(classifyLocalRequest(text, { interpretation: read({ taskType: 'coding', risk: null }) }).taskType, 'coding', 'an open field does not take the others with it');
  assert.deepEqual(classifyLocalRequest('write a poem', { interpretation: { ...missing, skipped: true } }), classifyLocalRequest('write a poem'));
  assert.equal(intentOperation({ text, interpretation: read({ taskType: 'creative' }) }).taskType, 'creative', 'the portable operation accepts the same reading');
});

test('only an opening message that asks for nothing takes the short path', () => {
  const greet = (overrides, options = {}) => isStandaloneGreeting({ text: 'Grüß Gott', messages: [], interpretation: read(overrides), ...options });
  assert.equal(greet(), true); assert.equal(isStandaloneGreeting({ text: 'Grüß Gott' }), false);
  for (const overrides of [{ taskType: 'factual' }, { risk: 'high' }, { needsCurrentData: true }, { needsCurrentData: null }, { risk: null }, { effects: [{ kind: 'send' }] }, { restrictions: { sources: [{ limit: 'noNetwork' }] } }]) assert.equal(greet(overrides), false, JSON.stringify(overrides));
  assert.equal(greet({}, { compactSummary: 'earlier' }), false);
  assert.equal(greet({}, { messages: [{ role: 'assistant', content: 'shall I?' }, { role: 'user', content: 'Grüß Gott' }] }), false, 'an answer inside a conversation keeps its context');
  assert.equal(isStandaloneGreeting({ text: 'hello', interpretation: read({ taskType: 'factual' }) }), false, 'the interpretation outranks the word list');
});

test('a fixed reply language outranks the interpretation, which outranks the word lists', () => {
  const locale = (chat, fields, replyLanguage = 'ja') => evaluate({ version: 1, op: 'locale', chat, text: 'please explain this', interpretation: { ...read({ replyLanguage }), text: 'please explain this' }, ...fields }).value;
  assert.deepEqual([locale({}), locale({}, { agentLanguage: 'ko' }), locale({ replyLanguage: 'es' }), locale({}, {}, null)], ['ja', 'ko', 'es', 'en']);
});

test('a goal remembers how its message was read until the user amends it', () => {
  const text = 'Grüß Gott', messages = [{ role: 'user', content: text }];
  assert.equal(startGoal(text, 'g', messages, read()).greeting, true);
  assert.equal('greeting' in startGoal(text, 'g', messages), false, 'the state is unchanged without an interpretation');
  const hello = [{ role: 'user', content: 'hello' }], missing = { modes: { intent: 'model' }, ok: false };
  assert.deepEqual([startGoal('hello', 'g', hello, missing).greeting, isStandaloneGreeting({ text: 'hello', interpretation: missing }), isStandaloneGreeting({ text: 'hello' })], [undefined, true, true], 'without a reading the rules know a greeting');
  assert.equal(goalCandidate(amendGoal(startGoal(text, 'g', messages, read()), '这个药一天要吃几次'), { reply: 'ok' }).phase, 'checking', 'what was added is no greeting');
});

test('a risk that the reading or the topic shows sends the answer to its reviewer, on every host', () => {
  const phase = (text, messages, interpretation) => goalCandidate(startGoal(text, 'g', messages, interpretation), { reply: 'ok', tools: [] }).phase;
  const text = 'Darf ich das zusammen nehmen', quiet = [{ role: 'user', content: text }];
  assert.deepEqual([phase(text, quiet), phase(text, quiet, read({ taskType: 'factual', risk: 'high' }))], ['finished', 'checking']);
  const topic = [{ role: 'user', content: '这个药一天要吃几次' }, { role: 'assistant', content: '两次。' }, { role: 'user', content: '那忘了吃一次呢' }];
  assert.deepEqual([phase('那忘了吃一次呢', topic), phase('那忘了吃一次呢', topic.slice(2))], ['checking', 'finished']);
});
