import assert from 'node:assert/strict';
import test from 'node:test';
import { createOpenAICompatibleReply } from '../openai.js';
import { payloadAppearance } from './reasoningAppearance.js';

test('portrait uses only explicit public effort fields', () => {
  assert.equal(payloadAppearance({ reasoning: { effort: 'XHIGH' } }), 'max');
  assert.equal(payloadAppearance({ reasoning_effort: 'high' }), 'high');
  assert.equal(payloadAppearance({ thinking: { type: 'disabled' } }), 'low');
  assert.equal(payloadAppearance({ generationConfig: { thinkingConfig: { thinkingLevel: 'MEDIUM' } } }), 'medium');
  assert.equal(payloadAppearance({ reasoning_effort: 'auto', usage: { reasoning_tokens: 5800 }, model: 'max' }), null);
});

test('a new request without effort goes back to baseline, including a capability-only response', async t => {
  let receipt = { reasoning_effort: 'xhigh' };
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    ...receipt, choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  }));
  const options = { authMode: 'api-key', model: 'opaque', baseUrl: 'https://fixture.invalid/v1',
    apiProtocol: 'chat-completions', apiKey: 'fixture', messages: [{ role: 'user', content: 'test' }] };
  const tiers = [];
  const onReasoningEffort = value => tiers.push(value);
  await createOpenAICompatibleReply({ ...options, onReasoningEffort });
  assert.deepEqual(tiers, ['medium', 'max']);
  receipt = {};
  await createOpenAICompatibleReply({ ...options, onReasoningEffort, modelCapabilities: { reasoning: false } });
  assert.deepEqual(tiers, ['medium', 'max', 'medium']);
});
