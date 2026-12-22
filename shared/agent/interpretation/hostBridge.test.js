import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { evaluate } from '../index.js';

// Phones only reach the interpretation through the packaged engine and JSON.
const context = vm.createContext({}, { codeGeneration: { strings: false, wasm: false } });
vm.runInContext(await readFile(new URL('../dist/agent-core.js', import.meta.url), 'utf8'), context, { timeout: 1000 });
function op(name, input) {
  context.__request = JSON.stringify({ version: 1, op: name, ...input });
  const packaged = JSON.parse(vm.runInContext('MeloAgent.evaluate(__request)', context, { timeout: 1000 }));
  assert.deepEqual(packaged, JSON.parse(JSON.stringify(evaluate({ version: 1, op: name, ...input }))));
  assert.equal(packaged.ok, true, JSON.stringify(packaged.error));
  return packaged.value;
}
const blank = { taskType: 'factual', risk: 'normal', restrictions: [], requestedEffects: [], needsCurrentData: false, continuesPrevious: false, replyLanguage: 'de', refersToPreviousAttachment: false, linksToRead: [] };
const read = (override, text, fields = {}, extra = {}) => op('interpretation', { action: 'reading', override, text, reply: JSON.stringify({ ...blank, ...fields }), ...extra });
const tools = ['calculator', 'web_search', 'fetch_url', 'native_web_search', 'image_generation', 'image'];

test('a host is told whether to ask, what to send and how to use the reply', () => {
  assert.deepEqual([op('interpretation', { action: 'modes' }).decides, op('interpretation', { action: 'request', text: 'hallo' })], [false, null], 'the default sends nothing');
  assert.deepEqual(op('interpretation', { action: 'reading', text: 'hallo', reply: 'x' }), { modes: op('interpretation', { action: 'modes' }).modes });
  const request = op('interpretation', { action: 'request', override: 'model', text: 'hallo', messages: [{ role: 'user', content: 'vorher' }], attachments: { current: ['image'] } });
  assert.deepEqual(JSON.parse(request.messages[0].content), { previous: ['vorher'], message: 'hallo', attachments: { current: ['image'], previous: [] } });
  assert.ok(request.systemPrompt.length > 100 && request.maxTokens > 0 && request.timeoutMs > 0);
  assert.equal(op('interpretation', { action: 'request', override: 'model', text: '  ' }), null);
  assert.equal(op('interpretation', { action: 'modes', saved: { intent: 'shadow' }, override: 'routing=model' }).compares, true);
  assert.equal(read('model', 'hallo', { replyLanguage: 'ja' }).value.replyLanguage, 'ja');
  assert.equal(evaluate({ version: 1, op: 'interpretation', action: 'other' }).error.code, 'UNKNOWN_OPERATION');
});

test('every decision a host asks for takes the reading', () => {
  const text = 'bitte bleib offline und rechne', offline = read('model', text, { restrictions: [{ limit: 'network', quote: 'bleib offline', standing: false }] });
  assert.deepEqual(op('requestToolAllowed', { text, tools }), tools);
  assert.deepEqual(op('requestToolAllowed', { text, tools, interpretation: offline }).filter(name => name !== 'calculator' && name !== 'image'), []);
  assert.deepEqual(op('turnAccess', { text, tools: tools.slice(0, 4), interpretation: offline }).allowed, ['calculator']);
  const fresh = 'was kostet das heute', wanted = read('model', fresh, { needsCurrentData: true });
  assert.deepEqual([op('lookupIntent', { text: fresh }), op('lookupIntent', { text: fresh, interpretation: wanted }), op('lookupIntent', { text, interpretation: read('model', text, { needsCurrentData: true, restrictions: [{ limit: 'network', quote: 'bleib offline', standing: false }] }) })], [false, true, false]);
  assert.equal(op('locale', { text: 'ok', interpretation: read('model', 'ok', { replyLanguage: 'ja' }) }), 'ja');
  assert.equal(op('intent', { text: 'hm', interpretation: read('model', 'hm', { taskType: 'creative' }) }).taskType, 'creative');
  const open = 'mach die Karten-App auf', phone = { executors: ['phone_use'], grants: ['phone_use'] }, asked = read('model', open, { requestedEffects: [{ kind: 'operate_device', target: open, confidence: 0.95, medium: 'none', revises: false }] });
  assert.equal(op('plan', { request: { text: open, capabilities: phone, config: {} } }).route, 'none');
  assert.equal(op('plan', { request: { text: open, capabilities: phone, config: {}, interpretation: asked } }).route, 'phone');
  assert.deepEqual(op('goal', { action: 'start', goal: open, id: 'g', messages: [], interpretation: asked }).delivery.requested, ['operate_device']);
});

test('a reading that did not arrive asks first and never permits', () => {
  const text = 'was gibt es Neues', missing = op('interpretation', { action: 'reading', override: 'model', text });
  assert.deepEqual([missing.ok, missing.reason], [false, 'REQUEST_FAILED']);
  const access = op('turnAccess', { text, tools, interpretation: missing });
  assert.deepEqual([access.allowed, access.confirm], [['calculator'], ['web_search', 'fetch_url', 'image_generation', 'image']]);
  assert.equal(op('requestToolAllowed', { text, tool: 'web_search', interpretation: missing }), false);
  // Limits saved for the rest of the turn keep the question open.
  assert.deepEqual(op('turnAccess', { policy: access.policy, tools: ['web_search'] }).confirm, ['web_search']);
  const none = op('interpretation', { action: 'reading', override: 'model', text, skipped: true });
  assert.deepEqual(op('turnAccess', { text, tools, interpretation: none }), op('turnAccess', { text, tools }), 'a connection that is never asked keeps the rules');
});

test('a reading holds for its own message only, and its limits hold wherever it is passed', () => {
  const open = 'mach die Karten-App auf', other = 'was bedeutet das', phone = { executors: ['phone_use'], grants: ['phone_use'] };
  const asked = read('model', open, { requestedEffects: [{ kind: 'operate_device', target: open, confidence: 0.95, medium: 'none', revises: false }] });
  assert.equal(op('plan', { request: { text: other, capabilities: phone, config: {}, interpretation: asked } }).route, 'none');
  assert.deepEqual(op('turnAccess', { text: other, tools: ['web_search'], interpretation: asked }).confirm, ['web_search'], 'nobody has read this one');
  const offline = read('model', 'bleib bitte offline', { restrictions: [{ limit: 'network', quote: 'bleib bitte offline', standing: false }] });
  for (const input of [{ policy: {} }, { policy: {}, texts: ['danke'] }, { text: 'bleib bitte offline' }]) assert.deepEqual(op('turnAccess', { ...input, tools: ['web_search', 'calculator'], interpretation: offline }).allowed, ['calculator']);
});
