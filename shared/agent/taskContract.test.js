import test from 'node:test';
import assert from 'node:assert/strict';
import { planRequest } from './search.js';
import { startGoal, goalReviewRequest } from './goal.js';
import { completionObservation } from './completion.js';
import { evaluate } from './index.js';
import { executionScene, executionContext } from './execution.js';

const reviewed = (goal, rows) => JSON.parse(goalReviewRequest(startGoal(goal), rows).messages[0].content).evidence[0].text;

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
