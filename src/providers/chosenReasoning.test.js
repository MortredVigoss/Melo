import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOpenAICompatibleReply, createCodexResponsesReply } from '../openai.js';
import { createRequestContext } from '../runtime/requestContext.js';
import { runWithRequestContext } from '../runtime/requestScope.js';
import { capabilitiesFromMetadata } from '../../shared/agent/modelCapabilities.js';

const DECLARED = { reasoning: true, reasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium' };
const TEXT = [{ type: 'output_text', text: 'factual' }];
const completed = { id: 'r', model: 'actual', status: 'completed', output: [{ type: 'message', role: 'assistant', content: TEXT }] };
const sse = value => new Response(`data: ${JSON.stringify({ type: 'response.completed', response: value })}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
const input = { model: 'some-model', systemPrompt: 'answer', messages: [{ role: 'user', content: 'test' }], authMode: 'api-key', apiKey: 'fixture', baseUrl: 'https://provider.invalid/v1' };

// How each kind of connection sends its request, and where the level stands in it.
const CONNECTIONS = {
  'ChatGPT login': {
    level: body => body.reasoning?.effort, usual: 'medium',
    send: (options, capture) => createCodexResponsesReply({ ...input, ...options, nativeWebSearchEnabled: false, nativeImageGenerationEnabled: false,
      _credentialProvider: async () => ({ loggedIn: true, accountId: 'fixture', accessToken: 'fixture-token' }),
      _fetchImpl: async (_url, request) => { capture(request); return sse(completed); } }),
  },
  'Responses API': { level: body => body.reasoning?.effort, options: { apiProtocol: 'responses' }, reply: () => sse(completed) },
  'chat completions': { level: body => body.reasoning_effort, options: { apiProtocol: 'chat-completions' }, reply: () => json({ model: 'actual', choices: [{ message: { content: 'factual' }, finish_reason: 'stop' }] }) },
  'Anthropic Messages': { level: body => body.output_config?.effort, options: { apiProtocol: 'anthropic' }, reply: () => json({ model: 'actual', stop_reason: 'end_turn', content: [{ type: 'text', text: 'factual' }], usage: {} }) },
};

for (const [name, connection] of Object.entries(CONNECTIONS)) test(`${name}: the picked level is in the request, and only when the model offers it`, async t => {
  const home = await mkdtemp(join(tmpdir(), 'melo-reasoning-wire-')), originalFetch = globalThis.fetch;
  t.after(async () => { globalThis.fetch = originalFetch; await rm(home, { recursive: true, force: true }); });
  let body = null;
  const capture = request => { body = JSON.parse(request.body); };
  globalThis.fetch = async (_url, request) => { capture(request); return connection.reply(); };
  const context = createRequestContext({ home, env: { MELO_MOCK_RESPONSE: '', MELO_CODEX_REASONING_EFFORT: '' } });
  const sent = options => runWithRequestContext(context, async () => {
    body = null;
    await (connection.send ? connection.send(options, capture) : createOpenAICompatibleReply({ ...input, ...connection.options, ...options }));
    return body;
  });

  for (const effort of DECLARED.reasoningEfforts) assert.equal(connection.level(await sent({ modelCapabilities: DECLARED, reasoningEffort: effort })), effort);

  const usual = await sent({ modelCapabilities: DECLARED });
  assert.equal(connection.level(usual), connection.usual, 'without a choice the request stays as it was');
  if (connection.send) return; // Its caller checks the level; see the entry point below.
  for (const options of [
    { modelCapabilities: DECLARED, reasoningEffort: 'xhigh' },
    { modelCapabilities: {}, reasoningEffort: 'high' },
    { modelCapabilities: { reasoning: false, reasoningEfforts: ['low', 'high'] }, reasoningEffort: 'high' },
    { modelCapabilities: { reasoning: true, reasoningEfforts: ['high'] }, reasoningEffort: 'high' },
  ]) assert.deepEqual(await sent(options), usual, JSON.stringify(options));
  const fast = await sent({ modelCapabilities: DECLARED, providerProfile: 'fast' });
  assert.deepEqual(await sent({ modelCapabilities: DECLARED, providerProfile: 'fast', reasoningEffort: 'high' }), fast, 'a quick internal request keeps its own setting');
});

test('Anthropic Messages leaves room for the answer behind long thinking and keeps an explicit limit', async () => {
  const { anthropicRequestBody } = await import('./anthropic.js');
  const limit = options => anthropicRequestBody({ model: 'm', systemPrompt: 's', messages: [{ role: 'user', content: 'x' }], ...options }).max_tokens;
  assert.equal(limit({}), 8192);
  assert.equal(limit({ reasoningEffort: 'medium' }), 8192);
  assert.equal(limit({ reasoningEffort: 'high' }), 32_000);
  assert.equal(limit({ reasoningEffort: 'high', maxTokens: 2048 }), 2048);
  assert.equal(limit({ maxTokens: 50_000 }), 8192);
});

test('levels listed one by one with their support are read, and a model without any stays undeclared', () => {
  const level = supported => ({ supported });
  const read = capabilitiesFromMetadata({ id: 'm', capabilities: { effort: { supported: true, low: level(true), medium: level(true), high: level(true), max: level(false) } } });
  assert.deepEqual([read.reasoning, read.reasoningEfforts, read.defaultReasoningEffort], [true, ['low', 'medium', 'high'], undefined]);
  assert.equal(capabilitiesFromMetadata({ id: 'm', capabilities: { effort: { supported: false, low: level(false) } } }).reasoningEfforts, undefined);
});
