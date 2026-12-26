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

test('a host is told whether to ask, what to send and how to use the reply', () => {
  assert.deepEqual([op('interpretation', { action: 'modes' }).decides, op('interpretation', { action: 'request', text: 'hallo' })], [false, null], 'the default sends nothing');
  assert.deepEqual(op('interpretation', { action: 'reading', text: 'hallo', reply: 'x' }), { modes: op('interpretation', { action: 'modes' }).modes });
  const request = op('interpretation', { action: 'request', override: 'model', text: 'hallo', messages: [{ role: 'user', content: 'vorher' }], attachments: { current: ['image'] } });
  assert.deepEqual(JSON.parse(request.messages[0].content), { previous: ['vorher'], message: 'hallo', attachments: { current: ['image'], previous: [] } });
  assert.ok(request.systemPrompt.length > 100 && request.maxTokens > 0 && request.timeoutMs > 0);
  assert.equal(op('interpretation', { action: 'request', override: 'model', text: '  ' }), null);
  assert.deepEqual(op('interpretation', { action: 'modes', saved: { intent: 'shadow' }, override: 'routing=model' }), { modes: { intent: 'rules', routing: 'model', restrictions: 'rules', authorization: 'rules', continuation: 'rules', delivery: 'rules' }, decides: true }, 'a comparison saved earlier left the decision where it was');
  assert.equal(read('model', 'hallo', { replyLanguage: 'ja' }).value.replyLanguage, 'ja');
  assert.equal(evaluate({ version: 1, op: 'interpretation', action: 'other' }).error.code, 'UNKNOWN_OPERATION');
});

test('every decision a host asks for takes the reading', () => {
  const text = 'bitte bleib offline und rechne', offline = read('model', text, { restrictions: [{ limit: 'network', quote: 'bleib offline', standing: false }] });
  assert.equal(op('locale', { text: 'ok', interpretation: read('model', 'ok', { replyLanguage: 'ja' }) }), 'ja');
  const phone = { executors: ['phone_use', 'web_search'], grants: ['phone_use', 'web_search'] };
  assert.deepEqual(op('plan', { request: { text, capabilities: phone, config: {}, interpretation: offline } }).network, { searchForbidden: true, fetchForbidden: true });
  const open = 'mach die Karten-App auf', asked = read('model', open, { requestedEffects: [{ kind: 'operate_device', target: open, confidence: 0.95, medium: 'none', revises: false }] });
  assert.deepEqual(op('goal', { action: 'start', goal: open, id: 'g', messages: [], interpretation: asked }).delivery.requested, ['operate_device']);
});

test('a reading that did not arrive says why', () => {
  const missing = op('interpretation', { action: 'reading', override: 'model', text: 'was gibt es Neues' });
  assert.deepEqual([missing.ok, missing.reason], [false, 'REQUEST_FAILED']);
});
