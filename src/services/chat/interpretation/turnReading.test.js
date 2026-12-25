import test from 'node:test';
import assert from 'node:assert/strict';
import { clearInterpretationCache } from './turnInterpretation.js';
import { interpretationTurn, readingConnection, readTurn, turnModes } from './turnReading.js';
import { runShadowInterpretation } from './shadowRun.js';

const config = { authMode: 'api-key', apiProtocol: 'chat-completions', apiKey: 'main-key', baseUrl: 'https://main.invalid/v1', model: 'chat-model', activeLlmProfileId: 'main',
  llmProfiles: { eyes: { authMode: 'api-key', apiKey: 'vision-key', baseUrl: 'https://vision.invalid/v1', model: 'vision-model' } }, imageSettings: { visionProfileId: 'eyes' } };
const reply = JSON.stringify({ taskType: 'factual', risk: 'normal', restrictions: [], requestedEffects: [], needsCurrentData: false, continuesPrevious: false, replyLanguage: 'en', refersToPreviousAttachment: false, linksToRead: [] });
const picture = [{ kind: 'image' }];
test.beforeEach(clearInterpretationCache);

test('nothing is requested before the turn unless a family uses the interpretation', async () => {
  const createReply = async () => assert.fail('no request');
  for (const modes of [undefined, {}, { intent: 'shadow', routing: 'rules' }, { nonsense: 'model' }]) {
    const reading = await readTurn({ text: 'hi', messages: [], config, modes, createReply });
    assert.equal(reading.ok, undefined); assert.equal(reading.receipts, undefined);
  }
  assert.equal((await readTurn({ text: '', messages: [], config, modes: { intent: 'model' }, createReply })).reason, 'NO_TEXT');
});

test('the evaluated reader decides without a choice of the user, any other one only with it', async () => {
  const chatgpt = { authMode: 'codex', baseUrl: 'https://chatgpt.invalid', model: 'chat-model', modelCatalogs: { codex: ['chat-model', 'gpt-6-luna'] } }, asked = [];
  const run = async (text, options) => (await readTurn({ text, messages: [], createReply: async row => { asked.push(row.model); return reply; }, ...options })).ok;
  assert.equal(await run('b1', { config: chatgpt }), true); assert.deepEqual(asked, ['gpt-6-luna']);
  assert.equal(await run('b2', { config }), undefined, 'a connection nobody evaluated');
  assert.equal(await run('b3', { config: { ...chatgpt, modelCatalogs: { codex: ['chat-model'] } } }), undefined, 'its small model is not served');
  assert.equal(await run('b4', { config: chatgpt, env: { MELO_INTERPRETER_MODEL: 'other' } }), undefined);
  assert.equal(await run('b5', { config: chatgpt, modes: Object.fromEntries(['routing', 'restrictions', 'authorization', 'continuation', 'delivery'].map(name => [name, 'rules'])) }), undefined);
  assert.equal(asked.length, 1);
  assert.equal(await run('b6', { config, modes: { restrictions: 'model' } }), true);
  // The picture goes to a connection of its own, and that reader was not evaluated.
  const eyes = { ...chatgpt, activeLlmProfileId: 'main', llmProfiles: config.llmProfiles, imageSettings: config.imageSettings }, reader = attachments => readingConnection(eyes, { attachments, env: {}, agentModel: '' });
  assert.deepEqual([turnModes(reader([])).restrictions, turnModes(reader(picture)).restrictions], ['model', 'rules']);
});

test('a request that the usage limit refused was never sent, so the rules decide without a question', async () => {
  let calls = 0;
  const reading = await readTurn({ text: 'c1', messages: [], config, modes: { restrictions: 'model' }, createReply: async () => { calls++; throw Object.assign(new Error('x'), { code: 'BUDGET_EXCEEDED' }); } });
  assert.deepEqual([reading.ok, reading.skipped, calls], [false, true, 1]);
});

test('a message with a picture is read by the connection that sees the picture, and by no other', async () => {
  const seen = [];
  const read = attachments => readTurn({ text: 'what is this', attachments, messages: [], modes: { intent: 'model' }, ...readingConnection(config, { attachments, env: {}, agentModel: '' }),
    createReply: async options => { seen.push([options.baseUrl, options.apiKey, options.model]); return reply; } });
  assert.equal((await read([])).ok, true); assert.equal((await read(picture)).ok, true);
  assert.deepEqual(seen, [['https://main.invalid/v1', 'main-key', 'chat-model'], ['https://vision.invalid/v1', 'vision-key', 'vision-model']]);
  // The reader chosen for the main connection may not exist on the other one.
  const chosen = { ...config, interpretation: { intent: 'model', model: 'small-main' } }, asked = [];
  for (const attachments of [[], picture]) await readTurn({ text: 'and this', attachments, messages: [], modes: chosen.interpretation, ...readingConnection(chosen, { attachments, env: {}, agentModel: '' }), env: { MELO_INTERPRETER_MODEL: 'small-env' },
    createReply: async options => { asked.push(options.model); return reply; } });
  assert.deepEqual(asked, ['small-env', 'vision-model']);
  const broken = readingConnection({ ...config, imageSettings: { visionProfileId: 'gone' } }, { attachments: picture, env: {}, agentModel: '' });
  assert.equal((await readTurn({ text: 'what is this', attachments: picture, messages: [], modes: { intent: 'model' }, ...broken, createReply: async () => assert.fail('no request') })).reason, 'NO_CONNECTION');
});

test('the comparison after the turn reuses its reading, also a failed one', async () => {
  const message = { id: 'm1', role: 'user', content: 'what is this', attachments: [] }, chat = { messages: [message] };
  const createReply = async () => assert.fail('the turn has already asked');
  for (const answer of [async () => reply, async () => { throw Object.assign(new Error('x'), { code: 'ECONNRESET' }); }]) {
    clearInterpretationCache();
    const reading = await readTurn({ text: message.content, messages: [], config, modes: { intent: 'model' }, createReply: answer });
    const row = await runShadowInterpretation({ chat, message, text: message.content, config: { ...config, interpretation: { intent: 'model' } }, reading, otherConnection: true, createReply });
    assert.deepEqual([row.ok, row.decided], [reading.ok, reading.ok ? ['intent'] : []]);
  }
  assert.deepEqual(interpretationTurn({ text: 'x', attachments: picture, messages: [{ role: 'user', attachments: [{ kind: 'Audio' }] }, { role: 'assistant', attachments: picture }] }).attachments, { current: ['image'], previous: ['audio', 'image'] });
});

test('a missing reading of the limits is tried once more before the turn goes on without it', async () => {
  const run = async (modes, answers, text) => { let calls = 0; const row = await readTurn({ text, messages: [], config, modes, createReply: async options => { options.onProviderResponse?.({ id: ++calls }); return answers[calls - 1] ?? 'no json'; } }); return [row.ok, calls, row.receipts.length, row.skipped]; };
  assert.deepEqual(await run({ restrictions: 'model' }, ['no json', reply], 'a1'), [true, 2, 2, undefined]);
  assert.deepEqual(await run({ restrictions: 'model' }, [], 'a2'), [false, 2, 2, undefined]);
  assert.deepEqual(await run({ intent: 'model' }, ['no json', reply], 'a3'), [false, 1, 1, undefined]);
  const limits = [];
  await readTurn({ text: 'a5', messages: [], config, modes: { restrictions: 'model' }, createReply: async options => { limits.push(options.timeoutMs); await new Promise(resolve => setTimeout(resolve, 20)); return 'no json'; } });
  assert.ok(limits.length === 2 && limits.every(Number.isInteger) && limits[1] <= limits[0] - 19 && limits[0] <= 6000, 'both attempts share one time limit');
  const stop = new AbortController(); let calls = 0;
  const stopped = await readTurn({ text: 'a4', messages: [], config, modes: { restrictions: 'model' }, signal: stop.signal, createReply: async () => { calls++; stop.abort(new Error('stop')); throw stop.signal.reason; } });
  assert.deepEqual([stopped.reason, calls], ['CANCELLED', 1]);
});
