import test from 'node:test';
import assert from 'node:assert/strict';
import { chosenEffort, normalizeReasoningChoice, reasoningLevels, reasoningState } from './reasoningLevel.js';

const caps = (efforts, usual) => ({ reasoning: true, reasoningEfforts: efforts, defaultReasoningEffort: usual });
const tiers = capabilities => reasoningLevels(capabilities).map(level => `${level.tier}:${level.effort}`);

test('only the levels a model declares are offered, in one order and under four names', () => {
  assert.deepEqual(tiers(caps(['xhigh', 'low', 'medium', 'high'])), ['low:low', 'medium:medium', 'high:high', 'max:xhigh']);
  assert.deepEqual(tiers(caps(['none', 'minimal', 'high', 'xhigh', 'max'])), ['low:minimal', 'high:high', 'max:max']);
  for (const nothing of [undefined, {}, caps(['high']), caps([]), { reasoning: false, reasoningEfforts: ['low', 'high'] }]) assert.deepEqual(reasoningLevels(nothing), []);
});

test('a choice holds for the model it was made for and never carries over to another one', () => {
  const choice = { effort: 'high', model: 'a' };
  assert.equal(chosenEffort(choice, 'a', caps(['low', 'high'])), 'high');
  assert.equal(chosenEffort(choice, 'b', caps(['low', 'high'])), null);
  assert.equal(chosenEffort(choice, 'a', caps(['low', 'medium'])), null);
  assert.equal(chosenEffort(null, 'a', caps(['low', 'high'])), null);
});

test('stored choices are checked before use', () => {
  assert.deepEqual(normalizeReasoningChoice({ effort: 'high', model: 'a', other: 1 }), { effort: 'high', model: 'a' });
  for (const bad of [null, 'high', { effort: 'high' }, { model: 'a' }, { effort: 'HIGH "', model: 'a' }, { effort: 'high', model: 'a\nb' }, { effort: 'high', model: 'x'.repeat(181) }]) assert.equal(normalizeReasoningChoice(bad), null);
});

test('the shown level is the picked one, else what is sent today, else nothing', () => {
  const model = 'a', offered = caps(['low', 'medium', 'high'], 'low');
  assert.equal(reasoningState({ model, capabilities: offered }).tier, 'low');
  assert.equal(reasoningState({ model, authMode: 'codex', capabilities: offered }).tier, 'medium');
  assert.equal(reasoningState({ model, authMode: 'codex', capabilities: offered, configured: 'high' }).tier, 'high');
  assert.equal(reasoningState({ model, capabilities: offered, choice: { effort: 'high', model } }).tier, 'high');
  assert.equal(reasoningState({ model, capabilities: caps(['low', 'high']) }).tier, null, 'a service that names no default is not guessed');
  assert.deepEqual([reasoningState({ model }).declared, reasoningState({ model, capabilities: { reasoning: false } }).declared], [false, true]);
});
