import test from 'node:test';
import assert from 'node:assert/strict';
import { familyReading, readingMissing } from './reading.js';
import { classifyLocalRequest, intentOperation, isStandaloneGreeting } from '../retrieval/intentRouter.js';
import { replyLocale } from '../locale.js';
import { startGoal, goalCandidate, amendGoal } from '../goal.js';

const value = (overrides = {}) => ({ taskType: 'casual', risk: 'normal', continuesPrevious: false, replyLanguage: 'es', effects: [], restrictions: { sources: [] }, needsCurrentData: false, ...overrides });
const read = (overrides, modes = { intent: 'model' }) => ({ modes, ok: true, value: value(overrides) });

test('a family reads the interpretation only in model mode and only when there is one', () => {
  assert.equal(familyReading(read(), 'intent').taskType, 'casual');
  for (const reading of [null, undefined, {}, read({}, { intent: 'shadow' }), read({}, { routing: 'model' }), { modes: { intent: 'model' }, ok: false, reason: 'TIMEOUT' }]) assert.equal(familyReading(reading, 'intent'), null);
  assert.equal(readingMissing({ modes: { intent: 'model' }, ok: false }, 'intent'), true);
  for (const reading of [null, read(), { modes: { intent: 'shadow' }, ok: false }]) assert.equal(readingMissing(reading, 'intent'), false);
});

test('task type and risk follow the interpretation, whatever the words are; an unreadable field returns to the rules', () => {
  const text = 'Schreib mir ein Gedicht';
  assert.deepEqual(classifyLocalRequest(text, { interpretation: read({ taskType: 'creative' }) }), { taskType: 'creative', riskLevel: 'normal', requiresVerification: false });
  assert.deepEqual(classifyLocalRequest(text, { interpretation: read({ taskType: 'high-stakes', risk: 'normal' }) }), { taskType: 'high-stakes', riskLevel: 'high', requiresVerification: true });
  assert.equal(classifyLocalRequest(text, { interpretation: read({ taskType: 'coding', risk: 'high' }) }).requiresVerification, true);
  const contextMessages = [{ role: 'user', content: '合同纠纷怎么处理' }, { role: 'user', content: '继续' }];
  for (const continuesPrevious of [true, null]) assert.equal(classifyLocalRequest('继续', { contextMessages, interpretation: read({ continuesPrevious }) }).riskLevel, 'high', 'a resumed task keeps its risk');
  assert.equal(classifyLocalRequest('继续', { contextMessages, interpretation: read({ continuesPrevious: false }) }).riskLevel, 'normal');
  const rules = classifyLocalRequest(text);
  for (const interpretation of [read({ taskType: null }), read({ risk: null }), read({}, { intent: 'shadow' }), { modes: { intent: 'model' }, ok: false }]) assert.deepEqual(classifyLocalRequest(text, { interpretation }), rules);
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
  const interpretation = read({ replyLanguage: 'ja' });
  assert.equal(replyLocale({}, 'please explain this', { interpretation }), 'ja');
  assert.equal(replyLocale({}, 'please explain this', { interpretation, agentLanguage: 'ko' }), 'ko');
  assert.equal(replyLocale({ replyLanguage: 'es' }, 'please explain this', { interpretation }), 'es');
  assert.equal(replyLocale({}, 'please explain this', { interpretation: read({ replyLanguage: null }) }), 'en');
});

test('a goal remembers how its message was read until the user amends it', () => {
  const text = 'Grüß Gott', messages = [{ role: 'user', content: text }];
  const finish = state => goalCandidate(state, { reply: 'Hallo!', tools: ['web_search'], context: { messages } }).phase;
  assert.equal(finish(startGoal(text, 'g', messages, read())), 'finished');
  assert.equal(finish(startGoal(text, 'g', messages)), 'checking');
  assert.equal('greeting' in startGoal(text, 'g', messages), false, 'the state is unchanged without an interpretation');
  assert.equal(finish(amendGoal(startGoal(text, 'g', messages, read()), 'and look up the weather')), 'checking');
});
