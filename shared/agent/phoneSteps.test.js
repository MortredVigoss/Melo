import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from './index.js';
import { startTurn, advanceTurn } from './turn.js';
import { mediaHandoffAction } from './media/appLinks.js';
import { toolEffect } from './toolEffects.js';
import { goalCandidate, startGoal, amendGoal } from './goal.js';
import { completionObservation, completionResult } from './completion.js';

// The phone steps added on 2026-11-14. The model calls them through the host's phone_* tools; the
// loop, the effect ledger and the receipts know each of them as phone_action with its action.
const valid = args => evaluate({ version: 1, op: 'validateTool', name: 'phone_action', arguments: args }).ok;

test('background delivery declaration is portable and bounded to known meanings', () => {
  assert.equal(valid({ action: 'finish', outcome: 'achieved', delivery: 'read_result', screen_id: 'b:owned', visible_text: '42' }), true);
  assert.equal(valid({ action: 'finish', outcome: 'achieved', delivery: 'app_state', screen_id: 'primary', visible_text: 'Active' }), true);
  assert.equal(valid({ action: 'finish', delivery: 'keep_forever' }), false);
  assert.equal(valid({ action: 'finish', delivery: true }), false);
  assert.equal(valid({ action: 'open_app', package_name: 'fixture.app', background: false }), true);
});

test('reading, waiting and handing a step to the user are not effects; moving the screen is', () => {
  for (const action of ['observe', 'list_apps', 'wait', 'collect', 'handoff', 'checkpoint', 'finish']) assert.equal(toolEffect('phone_action', { action }), 'read', action);
  for (const action of ['open_app', 'open_link', 'intent', 'tap', 'type_text', 'submit_input', 'swipe', 'scroll', 'back', 'home', 'recents', 'notifications']) assert.equal(toolEffect('phone_action', { action }), 'write', action);
  // Posting a notification and writing the clipboard are effects; reading the clipboard is not.
  assert.equal(toolEffect('phone_action', { action: 'notify', title: 'x' }), 'write'); assert.equal(toolEffect('phone_action', { action: 'clipboard', text: 'x' }), 'write');
  assert.equal(toolEffect('phone_action', { action: 'clipboard', get: true }), 'read');
  assert.equal(toolEffect('phone_action', { action: 'shell', command: 'ls' }), 'write');
});

test('the canonical step accepts the new actions with their own arguments and nothing out of range', () => {
  const screen = { screen_id: 'screen' };
  for (const args of [
    { action: 'observe', detail: true },
    { action: 'scroll', ...screen, direction: 'down' }, { action: 'scroll', ...screen, direction: 'left', node_id: 'n6' },
    { action: 'collect', ...screen, node_id: 'n6', max_pages: 30, until: 'Row 25' },
    { action: 'tap', ...screen, node_id: 'n3', long: true },
    { action: 'type_text', ...screen, node_id: 'n4', text: '咖啡', submit: true },
    { action: 'recents' }, { action: 'notifications' }, { action: 'home' },
    { action: 'handoff', reason: '请输入验证码' },
    { action: 'intent', kind: 'alarm', hour: 7, minute: 30, message: '起床' }, { action: 'intent', kind: 'timer', seconds: 300 },
    { action: 'intent', kind: 'navigate', destination: 'Home', mode: 'drive' }, { action: 'intent', kind: 'settings', page: 'wifi' },
    { action: 'intent', kind: 'sms', number: '0400000000', text: 'On my way' }, { action: 'intent', kind: 'share', text: 'hello', app_name: '微信' },
    { action: 'intent', kind: 'alarm', hour: 6, minute: 45, days: [1, 2, 3, 4, 5] },
    { action: 'intent', kind: 'calendar', title: '牙医', begin: '2026-11-20T15:00+11:00', end: '2026-11-20T16:00+11:00', location: 'Sydney', all_day: false },
    { action: 'notify', title: '记得带伞', text: '明天有雨' }, { action: 'clipboard', text: 'hello' }, { action: 'clipboard', get: true },
    { action: 'shell', command: 'ls /sdcard/Download', timeout_ms: 1000 }, { action: 'open_app', package_name: 'com.example.app', background: true },
  ]) assert.equal(valid(args), true, JSON.stringify(args));
  for (const args of [
    { action: 'unsupported_command', command: 'ignored' }, { action: 'observe', detail: 'yes' }, { action: 'scroll', ...screen, direction: 'sideways' },
    { action: 'collect', ...screen, node_id: 'n6', max_pages: 31 }, { action: 'tap', ...screen, node_id: 'n3', long: 'true' },
    { action: 'intent', kind: 'pay' }, { action: 'intent', kind: 'alarm', hour: 24, minute: 0 }, { action: 'intent', kind: 'timer', seconds: 0 },
    { action: 'intent', kind: 'navigate', destination: 'Home', mode: 'teleport' }, { action: 'handoff', reason: 'x'.repeat(301) },
    { action: 'intent', kind: 'alarm', hour: 6, minute: 0, days: [0] }, { action: 'intent', kind: 'alarm', hour: 6, minute: 0, days: [8] }, { action: 'clipboard', get: 'yes' },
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
  for (const action of ['scroll', 'collect', 'intent', 'handoff', 'recents', 'notifications', 'open_link', 'notify', 'clipboard']) assert.ok(tool.parameters.properties.action.enum.includes(action), action);
  const policy = evaluate({ version: 1, op: 'phonePolicy' }).value;
  assert.ok(policy.includes('phone_finish')); assert.ok(policy.includes('phone_workflow')); assert.ok(!policy.includes('phone_action'));
});

// 2026-11-14, user decision: the check request at the end of a phone task is left out when the host
// itself read the stated result off the screen. Everything that weakens that proof keeps the check.
const shownGoal = '打开设置并停在蓝牙页';
const shownProof = { version: 1, checked: true, predicate: 'screen.shows', goal: shownGoal, source: 'ui_tree', packageName: 'com.android.settings', screenId: 's9', text: '蓝牙' };
const phoneRow = (action, data = {}, options = {}) => completionObservation({ id: `row-${action}`, name: 'phone_action', arguments: { action }, ok: true, executed: true, data: { ok: true, ...data }, ...options });
const finished = (changes = {}, options = {}) => phoneRow('finish', { verification: 'visible_facts', native_completion: { ...shownProof, ...changes } }, options);
const shownCandidate = (rows, state = startGoal(shownGoal), extra = {}) => goalCandidate(state, { reply: '已停在蓝牙页。', roundsLeft: 10, tools: ['phone_action'], observations: rows, ...extra });

test('a phone-only turn that ends with a finish the host checked on the screen is delivered without a check request', () => {
  const rows = [...phoneRow('open_app'), ...phoneRow('tap'), ...finished()];
  const state = shownCandidate(rows);
  assert.equal(state.phase, 'finished'); assert.equal(state.decision, 'complete'); assert.equal(state.nativeProof, 'screen.shows');
  assert.deepEqual(state.requirements, [{ text: shownGoal, kind: 'external_effect', status: 'met', evidenceIds: ['row-finish'] }]);
  assert.equal(completionResult({ goal: shownGoal, reply: state.candidate, task: state, observations: rows }).outcome, 'completed');
  assert.equal(evaluate({ version: 1, op: 'goal', action: 'candidate', state: startGoal(shownGoal), observations: rows, candidate: { reply: '已停在蓝牙页。', tools: ['phone_action'], roundsLeft: 5 } }).value.decision, 'complete');
});

test('the check is kept when the proof is weaker than that', () => {
  // The proof itself: not checked, another goal, nothing named, another kind of proof, a failed or unexecuted finish.
  for (const rows of [finished({ checked: false }), finished({ goal: '打开设置' }), finished({ text: '' }), finished({ packageName: '' }), finished({ screenId: '' }), finished({ source: 'screenshot' }),
    finished({ predicate: 'app.opened' }), finished({}, { ok: false }), finished({}, { executed: false }), phoneRow('finish', { verification: 'visible_facts' })]) assert.equal(shownCandidate(rows).phase, 'checking');
  // A step after the finish, or anything in the turn that was not a phone step.
  assert.equal(shownCandidate([...finished(), ...phoneRow('tap')]).phase, 'checking');
  assert.equal(shownCandidate([...phoneRow('shell'), ...finished()]).phase, 'checking');
  assert.equal(shownCandidate([...completionObservation({ id: 'looked-up', name: 'web_search', ok: true, executed: true, output: 'result' }), ...finished()]).phase, 'checking');
  // The user added to the goal after the phone run began; an answer that flags a doubt; an answer a check already sent back.
  assert.equal(shownCandidate(finished(), amendGoal(startGoal(shownGoal), '顺便告诉我已配对的设备')).phase, 'checking');
  assert.equal(shownCandidate(finished(), startGoal(shownGoal), { uncertainClaim: '不确定是否已连接' }).phase, 'checking');
  assert.equal(shownCandidate(finished(), { ...startGoal(shownGoal), sentBack: { input: 'earlier', verdict: {} } }).phase, 'checking');
});

test('the reviewer and final receipt reject unbound or stale finish receipts as external effects', async () => {
  const { reviewGoal } = await import('./goal.js');
  const verdict = { decision:'complete', turnKind:'task', reasonType:'fulfilled',
    requirements:[{text:shownGoal, kind:'external_effect', status:'met', evidenceIds:['row-finish']}] };
  for (const [rows, valid] of [
    [phoneRow('finish', {native_completion:{checked:true}}), false],
    [finished({goal:'another request'}), false],
    [finished({screenId:''}), false],
    [finished({source:'model'}), false],
    [finished({predicate:'other'}), false],
    [[...finished(), ...phoneRow('tap')], false],
    [finished(), true],
  ]) {
    // Include a prior lookup to take the ordinary review path in the valid case.
    const observations = [...completionObservation({id:'lookup', name:'file_read', output:'instructions', ok:true, executed:true}), ...rows];
    const candidate = shownCandidate(observations);
    assert.equal(candidate.phase, 'checking');
    const check = reviewGoal(candidate, JSON.stringify(verdict), observations);
    assert.equal(check.decision === 'complete', valid, JSON.stringify(rows));
    if (!valid) assert.equal(check.reason, 'GOAL_EVIDENCE_INVALID');
    for (const terminalReason of ['', 'LIMIT_DELIVERED']) {
      const result = completionResult({goal:shownGoal, observations, reply:candidate.candidate, task:verdict, terminalReason});
      assert.equal(result.outcome === 'completed', valid, JSON.stringify(rows));
    }
  }
});
