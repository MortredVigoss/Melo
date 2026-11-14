import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from './index.js';
import { startTurn, advanceTurn } from './turn.js';
import { mediaHandoffAction } from './media/appLinks.js';
import { toolEffect } from './toolEffects.js';

// The phone steps added on 2026-11-14. The model calls them through the host's phone_* tools; the
// loop, the effect ledger and the receipts know each of them as phone_action with its action.
const valid = args => evaluate({ version: 1, op: 'validateTool', name: 'phone_action', arguments: args }).ok;

test('reading, waiting and handing a step to the user are not effects; moving the screen is', () => {
  for (const action of ['observe', 'list_apps', 'wait', 'collect', 'handoff', 'checkpoint', 'finish']) assert.equal(toolEffect('phone_action', { action }), 'read', action);
  for (const action of ['open_app', 'open_link', 'intent', 'tap', 'type_text', 'submit_input', 'swipe', 'scroll', 'back', 'home', 'recents', 'notifications']) assert.equal(toolEffect('phone_action', { action }), 'write', action);
});

test('the canonical step accepts the new actions with their own arguments and nothing out of range', () => {
  const screen = { screen_id: 'screen' };
  for (const args of [
    { action: 'observe', detail: true },
    { action: 'scroll', ...screen, direction: 'down' }, { action: 'scroll', ...screen, direction: 'left', node_id: 'n6' },
    { action: 'collect', ...screen, node_id: 'n6', max_pages: 20, until: 'Row 25' },
    { action: 'tap', ...screen, node_id: 'n3', long: true },
    { action: 'type_text', ...screen, node_id: 'n4', text: '咖啡', submit: true },
    { action: 'recents' }, { action: 'notifications' }, { action: 'home' },
    { action: 'handoff', reason: '请输入验证码' },
    { action: 'intent', kind: 'alarm', hour: 7, minute: 30, message: '起床' }, { action: 'intent', kind: 'timer', seconds: 300 },
    { action: 'intent', kind: 'navigate', destination: 'Home', mode: 'drive' }, { action: 'intent', kind: 'settings', page: 'wifi' },
    { action: 'intent', kind: 'sms', number: '0400000000', text: 'On my way' }, { action: 'intent', kind: 'share', text: 'hello', app_name: '微信' },
  ]) assert.equal(valid(args), true, JSON.stringify(args));
  for (const args of [
    { action: 'shell', command: 'rm' }, { action: 'observe', detail: 'yes' }, { action: 'scroll', ...screen, direction: 'sideways' },
    { action: 'collect', ...screen, node_id: 'n6', max_pages: 21 }, { action: 'tap', ...screen, node_id: 'n3', long: 'true' },
    { action: 'intent', kind: 'pay' }, { action: 'intent', kind: 'alarm', hour: 24, minute: 0 }, { action: 'intent', kind: 'timer', seconds: 0 },
    { action: 'intent', kind: 'navigate', destination: 'Home', mode: 'teleport' }, { action: 'handoff', reason: 'x'.repeat(301) },
  ]) assert.equal(valid(args), false, JSON.stringify(args));
});

test('a new step that moves the screen clears earlier device errors and one that only reads does not', () => {
  for (const [action, resolved] of [['scroll', true], ['intent', true], ['handoff', true], ['recents', true], ['notifications', true], ['collect', false], ['observe', false]]) {
    let state = startTurn({ runId: 'steps', turnId: 'chat', allowedTools: ['phone_action'], now: 0 });
    const observe = (step, ok, progressKey, now) => { state = advanceTurn(state, { type: 'device-observation', runId: 'steps', turnId: 'chat', action: step, ok, progressKey }, now); };
    observe('tap', false, 'failed-target', 1);
    observe(action, true, 'next-screen', 2);
    assert.equal(state.deviceProgress.unresolvedErrors, resolved ? 0 : 1, action);
  }
});

test('after a content link is opened a scoped media task may look further or hand over, and still not search in the app', () => {
  const goal = '在网页搜索 B站视频，之后打开，不要在 App 内搜索';
  for (const action of ['scroll', 'handoff']) assert.equal(mediaHandoffAction({ goal, arguments: { action }, opened: true }).ok, true, action);
  for (const action of ['scroll', 'handoff', 'collect', 'intent']) assert.equal(mediaHandoffAction({ goal, arguments: { action } }).code, 'MEDIA_LINK_REQUIRED', action);
  for (const action of ['type_text', 'collect', 'intent', 'open_app']) assert.equal(mediaHandoffAction({ goal, arguments: { action }, opened: true }).code, 'MEDIA_LINK_REQUIRED', action);
});

test('the catalog still offers one phone_action, which a host presents as its phone tools', () => {
  const tool = evaluate({ version: 1, op: 'catalog', names: ['phone_action'] }).value[0];
  assert.equal(tool.name, 'phone_action'); assert.deepEqual(tool.parameters.required, ['action']);
  for (const action of ['scroll', 'collect', 'intent', 'handoff', 'recents', 'notifications', 'open_link']) assert.ok(tool.parameters.properties.action.enum.includes(action), action);
  const policy = evaluate({ version: 1, op: 'phonePolicy' }).value;
  assert.ok(policy.includes('phone_finish')); assert.ok(policy.includes('phone_workflow')); assert.ok(!policy.includes('phone_action'));
});
