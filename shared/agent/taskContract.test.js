import test from 'node:test';
import assert from 'node:assert/strict';
import { planRequest } from './search.js';
import { startGoal, goalReviewRequest } from './goal.js';
import { completionObservation } from './completion.js';
import { evaluate } from './index.js';
import { executionScene, executionContext } from './execution.js';
import { getRequestNetworkPolicy, requestUrls } from './retrieval/requestPolicy.js';

const reviewed = (goal, rows) => JSON.parse(goalReviewRequest(startGoal(goal), rows).messages[0].content).evidence[0].text;

test('routing suggestions never require executing a device action for feedback', () => {
  const plan = planRequest({ text: '明明已经开始了导航，你这里还在一直找', capabilities: { grants: ['phone_use'], executors: ['phone_use'] } });
  assert.deepEqual(plan.requiredTools, []);
  assert.deepEqual(plan.toolDependencies, {});
});

test('atomic phone capability advertises the actual tool and has portable effect semantics', () => {
  const plan = planRequest({ text: '打开音乐', capabilities: { grants: ['phone_action'], executors: ['phone_action'] } });
  assert.ok(plan.availableTools.includes('phone_action'));
  assert.ok(!plan.availableTools.includes('phone_use'));
  assert.ok(!plan.instructions.includes('phone_use'));
  for (const [action, effect] of [['observe', 'read'], ['tap', 'write'], ['finish', 'read']]) {
    assert.equal(evaluate({ version: 1, op: 'toolEffect', name: 'phone_action', arguments: { action } }).value, effect);
  }
  assert.equal(evaluate({ version: 1, op: 'validateTool', name: 'phone_action', arguments: { action: 'observe', include_screenshot: 'yes' } }).ok, false);
  assert.equal(evaluate({ version: 1, op: 'validateTool', name: 'phone_action', arguments: { action: 'type_text', screen_id: 'current', node_id: 'editor', text: '' } }).ok, true);
});

test('large UI trees cannot truncate the native proof out of the evidence', () => {
  const data = { nodes: 'large untrusted tree'.repeat(500), status: 'achieved', verification: 'visible_facts', package_name: 'fixture.app' };
  const rows = completionObservation({ id: 'finish', name: 'phone_action', arguments: { action: 'finish', visible_text: 'Navigation active', expected_package: 'fixture.app' }, ok: true, executed: true, data, output: JSON.stringify(data) });
  const body = reviewed('Navigate Home', rows);
  assert.match(body, /visible_facts/);
  assert.match(body, /Navigation active/);
});

test('prohibiting a specific UI action does not revoke unrelated capabilities', () => {
  const capabilities = { grants: ['phone_action', 'web_search', 'fetch_url'], executors: ['phone_action', 'web_search', 'fetch_url'] };
  const config = { search: { backend: 'http', endpoint: 'https://search.fixture.invalid' } };
  for (const text of [
    '在当前测试页面导航到 Home，确认开始后停止；不要打开路线详情，也不要关闭导航。',
    'Open the music app and find the song. Do not open an advertisement or play the song.',
    '搜索 brunch 的资料，不要打开 Google Maps。',
  ]) {
    const plan = planRequest({ text, capabilities, config });
    for (const name of ['phone_action', 'web_search', 'fetch_url']) assert.ok(plan.availableTools.includes(name), `${text}: ${name}`);
  }
  const denied = planRequest({ text: '搜索 brunch，不要操作手机', capabilities, config });
  assert.ok(!denied.availableTools.includes('phone_action'));
  assert.ok(denied.availableTools.includes('web_search'));
});

test('explicit URL access prohibitions remain enforced independently of app-action restrictions', () => {
  for (const text of [
    '不要打开 https://example.com ，只解释结构',
    'Do not open https://example.com; explain the URL.',
    '不要访问这个网址 https://example.com',
  ]) {
    assert.equal(getRequestNetworkPolicy(text).fetchForbidden, true, text);
    assert.deepEqual(requestUrls(text), [], text);
  }
  for (const text of ['搜索 brunch，不要打开 Google Maps。', 'Do not open an advertisement. Search for brunch online.']) {
    assert.equal(getRequestNetworkPolicy(text).fetchForbidden, false, text);
  }
});

test('UI fact projection preserves page query after verbose Chrome node metadata', () => {
  const data = { nodes: [{ text: 'Address', geometry: 'x'.repeat(8000) }, { text: 'Result detail' }, { text: 'new query' }], verification: 'visible_facts' };
  const rows = completionObservation({ id: 'read', name: 'phone_action', ok: true, executed: true, data, output: JSON.stringify(data).slice(0, 4000) });
  assert.match(reviewed('Read query', rows), /new query/);
});

test('portable scenes and historical context never contain native screen payloads', () => {
  const input = JSON.stringify({ action: 'type_text', text: 'private-input-marker', screen_id: 'private-screen-id' });
  const result = { ok: true, package_name: 'fixture.app', nodes: [{ text: 'private-screen-marker' }], applied_effects: [{ input: 'private-input-marker' }] };
  let scene = executionScene({ action: 'create', runId: 'one', chatId: 'chat', at: 'now' });
  scene = executionScene({ action: 'event', scene, event: { id: 'call', name: 'phone_action', kind: 'operation', input, output: JSON.stringify(result), result, status: 'completed' } });
  assert.doesNotMatch(JSON.stringify(scene), /private-(?:input|screen)-marker|private-screen-id/);
  assert.match(JSON.stringify(scene), /fixture.app/);
  const old = { ...scene, operations: [{ id: 'old', name: 'phone_action', status: 'completed', input, output: JSON.stringify(result) }] };
  assert.doesNotMatch(executionContext([old]), /private-(?:input|screen)-marker|private-screen-id/);
});
