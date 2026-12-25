import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearInterpretationCache, interpretationConnection, interpreterModel, interpretTurn, readerOptions } from './turnInterpretation.js';
import { interpretationSchema } from '../../../../shared/agent/interpretation/schema.js';
import { interpretationDifferences, interpretationView, rulesView } from './rulesView.js';
import { runShadowInterpretation } from './shadowRun.js';
import { flushPerformanceLogs } from '../../../runtime/performanceTrace.js';

const connection = { authMode: 'api-key', apiProtocol: 'chat-completions', apiKey: 'fixture-key', baseUrl: 'https://models.invalid/v1', model: 'chat-model' };
const reading = (overrides = {}) => JSON.stringify({ taskType: 'factual', risk: 'normal', restrictions: [], requestedEffects: [], needsCurrentData: false,
  continuesPrevious: false, replyLanguage: 'en', refersToPreviousAttachment: false, linksToRead: [], ...overrides });
const read = (options = {}) => interpretTurn({ text: 'How tall is the tower?', connection, ...options });
test.beforeEach(clearInterpretationCache);

test('one tool-free request on the connection of the turn; an identical turn is answered from memory', async () => {
  const requests = [];
  const createReply = async options => { requests.push(options); options.onProviderResponse({ usage: { input: 100, output: 20 } }); return reading(); };
  const outcome = await read({ createReply });
  assert.equal(outcome.ok, true); assert.equal(outcome.value.taskType, 'factual');
  const { purpose, model, nativeWebSearchEnabled, nativeImageGenerationEnabled, functionTools, apiKey, baseUrl } = requests[0];
  assert.deepEqual({ purpose, model, nativeWebSearchEnabled, nativeImageGenerationEnabled, functionTools, apiKey, baseUrl },
    { purpose: 'interpretation', model: 'chat-model', nativeWebSearchEnabled: false, nativeImageGenerationEnabled: false, functionTools: undefined, apiKey: 'fixture-key', baseUrl: 'https://models.invalid/v1' });
  assert.deepEqual(outcome.receipts, [{ usage: { input: 100, output: 20 }, purpose: 'interpretation' }]);
  assert.equal((await read({ createReply })).cached, true);
  for (const change of [{ connection: { ...connection, model: 'other' } }, { attachments: { current: ['image'] } }, { messages: [{ role: 'user', content: 'before' }] }]) assert.equal((await read({ createReply, ...change })).cached, undefined);
  assert.equal(requests.length, 4);
});

test('failures resolve to a reason, are not remembered and never throw', async () => {
  for (const [createReply, reason, signal] of [
    [async () => { throw Object.assign(new Error('x'), { code: 'ECONNRESET' }); }, 'ECONNRESET'],
    [async () => 'I cannot do that', 'INVALID_JSON'],
    [async () => { throw new Error('stopped'); }, 'CANCELLED', AbortSignal.abort()],
    [() => { throw new TypeError('sync'); }, 'TypeError'],
  ]) {
    const outcome = await read({ createReply, signal });
    assert.equal(outcome.ok, false); assert.equal(outcome.reason, reason);
  }
  assert.equal((await read({ createReply: async () => reading() })).ok, true);
});

test('a provider that ignores its deadline cannot hold the caller', { timeout: 20_000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal;
  const waiting = read({ createReply: options => { signal = options.signal; return new Promise(() => {}); } });
  await Promise.resolve(); t.mock.timers.tick(60_000);
  assert.equal((await waiting).reason, 'TIMEOUT'); assert.equal(signal.aborted, true, 'the request is cancelled');
  const controller = new AbortController();
  const running = read({ text: 'another', signal: controller.signal, createReply: () => new Promise(() => {}) });
  controller.abort();
  assert.equal((await running).reason, 'CANCELLED');
});

test('a connection with a usage limit is read as well, and its request says what it may use at most', async () => {
  const seen = [], createReply = async options => { seen.push(options); return reading(); };
  const profile = { ...connection, id: 'p1', usageBudget: { limits: [{ period: 'day', metric: 'cost', max: 1 }] } };
  const on = usageBudget => ({ activeLlmProfileId: 'p1', llmProfiles: { p1: { ...profile, usageBudget } } });
  assert.equal((await read({ config: on(profile.usageBudget), createReply })).ok, true);
  assert.equal((await read({ text: 'unlimited', config: on({ limits: [] }), createReply })).ok, true);
  const [{ usageEstimate: estimate, maxTokens }, free] = seen;
  assert.deepEqual([estimate.output, estimate.tokens, free.usageEstimate], [maxTokens, estimate.input + maxTokens, undefined]); assert.ok(estimate.input > 1000);
  // Under a cost limit a small model without a price could never be admitted.
  const official = { ...connection, baseUrl: 'https://api.openai.com/v1' }, catalogs = { 'api-key': ['gpt-4.1-mini'] }, meters = [{ metric: 'input', price: 1, per: 1 }];
  const small = usageBudget => interpreterModel({ connection: official, config: { modelCatalogs: catalogs, activeLlmProfileId: 'p1', llmProfiles: { p1: { ...profile, ...official, usageBudget } } } });
  assert.deepEqual([{ ...profile.usageBudget, prices: { 'chat-model': { meters } } }, { ...profile.usageBudget, prices: { 'gpt-4.1-mini': { meters } } }, { limits: [{ period: 'day', metric: 'tokens', max: 9 }] }].map(small), ['chat-model', 'gpt-4.1-mini', 'gpt-4.1-mini']);
});

test('the connection and model follow the turn; the small preset is used only where it is served', () => {
  const catalogs = { 'api-key': ['gpt-4.1-mini'], codex: ['gpt-6-luna'] };
  const official = { ...connection, baseUrl: 'https://api.openai.com/v1' };
  assert.equal(interpreterModel({ config: { modelCatalogs: catalogs }, connection: official }), 'gpt-4.1-mini');
  assert.equal(interpreterModel({ config: { modelCatalogs: catalogs }, connection }), 'chat-model', 'a compatible service has its own names');
  assert.equal(interpreterModel({ config: { modelCatalogs: { 'api-key': ['x'] } }, connection: official }), 'chat-model');
  assert.equal(interpreterModel({ config: { modelCatalogs: catalogs }, connection: { ...connection, authMode: 'codex' } }), 'gpt-6-luna');
  assert.equal(interpreterModel({ config: { modelCatalogs: catalogs }, connection: { ...connection, authMode: 'local' } }), 'chat-model');
  assert.equal(interpreterModel({ config: { interpretation: { model: 'chosen' } }, connection }), 'chosen');
  assert.equal(interpreterModel({ config: { interpretation: { model: 'chosen' } }, env: { MELO_INTERPRETER_MODEL: 'override' }, connection }), 'override');
  const env = { MELO_API_KEY: 'env-key', MELO_BASE_URL: 'https://env.invalid', MELO_MODEL: 'env-model' };
  assert.deepEqual(interpretationConnection({ ...connection, activeLlmProfileId: 'p1' }, env), connection);
  assert.deepEqual(interpretationConnection(connection, env), { ...connection, apiKey: 'env-key', baseUrl: 'https://env.invalid', model: 'env-model' });
});

test('only the small model known to accept it reads without thinking, and only a service that enforces it is sent the shape', () => {
  const codex = { ...connection, authMode: 'codex' }, effort = (row, model) => readerOptions({ connection: row, model }).fastReasoningEffort;
  assert.equal(effort(codex, 'gpt-6-luna'), 'none');
  assert.deepEqual([effort(codex, 'gpt-6.1-sol'), effort(connection, 'gpt-4.1-mini'), effort(connection, 'gpt-6-luna')], [undefined, undefined, undefined]);
  assert.deepEqual(readerOptions({ connection: codex, model: 'x' }).outputSchema.schema, interpretationSchema()); assert.equal(readerOptions({ connection, model: 'x' }).outputSchema, undefined);
});

const message = { id: 'm2', role: 'user', content: 'Antworte bitte vollständig offline', attachments: [] };
const chat = { messages: [{ id: 'm0', role: 'user', content: 'earlier', attachments: [{ kind: 'audio' }] }, { id: 'm1', role: 'assistant', content: 'REPLY' }, message, { id: 'm3', role: 'assistant', content: 'LATER' }] };
const shadow = (options = {}) => runShadowInterpretation({ chat, message, text: message.content, config: { ...connection, interpretation: { restrictions: 'shadow' } }, ...options });

test('no shadow request while every family uses its rules, or when another connection reads the picture', async () => {
  const createReply = async () => assert.fail('nothing may be requested');
  assert.equal(await shadow({ config: connection, createReply }), null);
  assert.equal(await shadow({ env: { MELO_INTERPRETATION: 'rules' }, createReply }), null);
  assert.equal(await shadow({ otherConnection: true, createReply }), null);
  assert.equal(await shadow({ text: '', createReply }), null);
});

test('a shadow run reads the turn as it was and logs which fields differ, never the words', async t => {
  const home = await mkdtemp(join(tmpdir(), 'melo-shadow-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  let sent;
  const createReply = async options => { sent = options.messages[0].content; options.onProviderResponse({ usage: { input: 9, output: 1 } });
    return reading({ taskType: 'creative', restrictions: [{ limit: 'noNetwork', quote: 'vollständig offline', standing: false }, { limit: 'send', quote: 'invented', standing: false }] }); };
  const row = await shadow({ home, identity: { chatId: 'chat-1' }, createReply });
  assert.deepEqual(JSON.parse(sent), { previous: ['earlier'], message: message.content, attachments: { current: [], previous: ['audio'] } });
  assert.deepEqual(row.differences, [{ family: 'restrictions', field: 'noNetwork', rules: false, model: true }, { family: 'restrictions', field: 'noSearch', rules: false, model: true }]);
  assert.deepEqual([row.unverifiedLimits, row.families, row.usage], [1, ['restrictions'], { input: 9, output: 1 }]);
  await flushPerformanceLogs();
  const log = await readFile(join(home, 'desktop/logs/interpretation.jsonl'), 'utf8');
  assert.deepEqual(JSON.parse(log), row);
  assert.doesNotMatch(log, /Antworte|offline|earlier|invented|fixture-key/);
  clearInterpretationCache();
  const failed = await shadow({ createReply: async () => '' });
  assert.deepEqual([failed.ok, failed.reason, failed.differences], [false, 'INVALID_JSON', []]);
});

test('a long paste is counted but not compared', async () => {
  const text = '\n'.repeat(60_000) + 'summarise';
  const started = Date.now(), row = await shadow({ text, createReply: async () => reading() });
  assert.deepEqual([row.ok, row.compared, row.reason], [true, false, 'TOO_LONG']);
  const long = { messages: [{ id: 'm0', role: 'user', content: '\n'.repeat(60_000) }, message] };
  assert.equal((await shadow({ chat: long, createReply: async () => reading() })).reason, 'TOO_LONG', 'a long history costs the same');
  assert.ok(Date.now() - started < 2000);
});

test('a field either side cannot state is not a difference', () => {
  const rules = rulesView({ text: '42' }, ['intent', 'restrictions']);
  assert.deepEqual(Object.keys(rules), ['intent', 'restrictions'], 'only the requested families are computed');
  assert.equal(rules.intent.replyLanguage, null);
  const limits = { noTools: false, noLocalTools: false, noNetwork: false, noSearch: false, contextOnly: false, deniedCapabilities: ['network'], deniedEffects: [], sources: [] };
  const model = interpretationView({ taskType: null, risk: 'normal', replyLanguage: 'en', needsCurrentData: null, continuesPrevious: false, effects: [], restrictions: limits });
  assert.deepEqual(interpretationDifferences(rules, model).map(row => row.field), ['noNetwork', 'noSearch']);
});
