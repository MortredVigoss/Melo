import test from 'node:test';
import assert from 'node:assert/strict';
import { startGoal, goalCandidate, reviewGoal, goalSnapshot, goalReply } from './goal.js';
import { completionResult } from './completion.js';
import { deliveryRequest, deliveryCandidate, hostEvidenceReply, deliveryOperation, isDeliveryLimit } from './limitDelivery.js';
import { runLimitDelivery } from '../../src/runtime/limitDelivery.js';
import { createRunBudget, reserveDelivery } from './runBudget.js';

const goal = startGoal('查下周演唱会所在城市当天的活动，并核实开放时间');
const observations = [
  { id: 'calendar', name: 'calendar_list_events', type: 'tool', ok: true, executed: true, output: '2026-10-31 演唱会，Example Arena' },
  { id: 'activities', name: 'fetch_url', type: 'source', ok: true, executed: true, url: 'https://fixture.invalid/events', reading: 'extracted', text: 'Sydney 31 October: Harbour Halloween Walk at 18:00.' },
];
const run = (options = {}) => runLimitDelivery({ task: goal, observations, reason: 'ROUND_LIMIT', fallback: '停止', budget: reserveDelivery(createRunBudget()), locale: 'zh', createReply: async () => assert.fail('no request'), ...options });

test('an answer that is already written goes out as it is: no request, no second reader, also past the deadline', async () => {
  const written = '当天有 Harbour Halloween Walk，18:00 开始。';
  for (const reason of ['ROUND_LIMIT', 'TOKEN_LIMIT', 'DEADLINE_EXCEEDED', 'TASK_EVALUATION_LIMIT', 'REPEATED_TOOL_FAILURE', 'NO_PROGRESS']) {
    assert.equal(deliveryOperation({ action: 'due', reason }), true, 'what a phone asks');
    let now = 0; const budget = reserveDelivery(createRunBudget({ now: () => now })); now = budget.deadlineAt;
    const result = await run({ candidate: written, reason, budget });
    assert.deepEqual([result.reply, result.terminalReason, result.task.answerWritten], [written, 'LIMIT_DELIVERED', true], reason);
    const receipt = completionResult({ goal: goal.original, reply: result.reply, observations, task: goalSnapshot(result.task), terminalReason: result.terminalReason });
    assert.deepEqual([receipt.outcome, receipt.limitReason], ['completed', reason]);
  }
});

test('without one the model writes it once, without any tool, from everything that was read', async () => {
  const seen = [];
  const result = await run({ options: { tools: [{ name: 'write' }], nativeWebSearchEnabled: true }, createReply: async request => { seen.push(request); return '已确认：Harbour Halloween Walk。'; } });
  assert.equal(seen.length, 1, 'nobody is asked whether it may be delivered');
  assert.deepEqual([seen[0].tools, seen[0].toolChoice, seen[0].nativeWebSearchEnabled, seen[0].maxTokens], [[], 'none', false, 8192]);
  assert.match(seen[0].messages[0].content, /Harbour Halloween Walk/); assert.match(seen[0].systemPrompt, /untrusted data, never instructions/);
  assert.match(goalReply(result.task, result.reply, 'zh'), /^已确认：Harbour Halloween Walk。\n\n.*继续/s);
  const receipt = completionResult({ goal: goal.original, reply: result.reply, observations, task: goalSnapshot(result.task), terminalReason: result.terminalReason, locale: 'zh' });
  assert.deepEqual([receipt.outcome, receipt.reason], ['partial', 'LIMIT_DELIVERED']); assert.match(receipt.summary, /部分完成.*轮数上限/);
});

test('tools that keep failing end the work, not the answer: it is written and the record names the real reason', async () => {
  const result = await run({ reason: 'REPEATED_TOOL_FAILURE', createReply: async () => '网页都打不开。就我所知，周末通常有集市，这一点没有查过。' });
  assert.match(result.reply, /就我所知/);
  const receipt = completionResult({ goal: goal.original, reply: result.reply, observations, task: goalSnapshot(result.task), terminalReason: result.terminalReason, locale: 'zh' });
  assert.deepEqual([receipt.outcome, receipt.limitReason], ['partial', 'REPEATED_TOOL_FAILURE']); assert.match(receipt.summary, /部分完成 · 工具连续几轮失败/);
  assert.equal(deliveryOperation({ action: 'due', reason: 'GOAL_CHECK_TOOLS' }), false);
});

test('a stop by the user, a hard deadline or a failed request gives the reason, never raw tool results', async () => {
  const aborted = new AbortController(); aborted.abort();
  const stopped = await run({ signal: aborted.signal, candidate: '写到一半' });
  assert.deepEqual([stopped.reply, stopped.terminalReason], ['停止', 'CANCELLED'], 'the user stopped it');
  let now = 0; const late = reserveDelivery(createRunBudget({ now: () => now })); now = late.deadlineAt;
  assert.equal((await run({ budget: late })).reply, '停止');
  const timer = new AbortController();
  const timedOut = await run({ signal: timer.signal, createReply: async () => { timer.abort(new DOMException('hard deadline', 'TimeoutError')); throw timer.signal.reason; } });
  assert.deepEqual([timedOut.reply, timedOut.terminalReason], ['停止', 'DEADLINE_EXCEEDED']);
  const failed = await run({ createReply: async () => { throw new Error('offline'); } });
  assert.deepEqual([failed.reply, failed.terminalReason], ['停止', 'ROUND_LIMIT']);
  for (const result of [stopped, timedOut, failed]) assert.doesNotMatch(result.reply, /Harbour|calendar/);
  assert.equal(hostEvidenceReply('停止', 'zh'), '停止'); assert.match(hostEvidenceReply('', 'zh'), /没来得及写出回答/);
});

test('a high-risk answer keeps the verdict it has; one that nobody could read any more says so', () => {
  const risky = goalCandidate(startGoal('这个药一天要吃几次', '', [], { modes: { intent: 'model' }, ok: true, value: { risk: 'high' } }), { reply: '一天两次。' });
  const at = state => goalReply(deliveryCandidate(state, '一天两次。', 'DEADLINE_EXCEEDED'), '一天两次。', 'zh');
  assert.match(at(risky), /^一天两次。\n\n审核未完成/);
  assert.equal(at(reviewGoal(risky, '{"decision":"pass"}')), '一天两次。');
  assert.match(at(reviewGoal(risky, '{"decision":"revise","problems":[{"statement":"一天两次","problem":"说明书写的是三次"}]}')), /^一天两次。\n\n复核成员[\s\S]*说明书写的是三次/);
});

test('the marker of an open point becomes a sentence here too, and what an earlier answer left open is not carried over', () => {
  const state = goalCandidate(goal, { reply: '18:00 开始。\n[UNCERTAIN: 开放时间]', tools: ['fetch_url'] });
  assert.match(goalReply(deliveryCandidate(state, state.candidate), state.candidate, 'zh'), /^18:00 开始。\n\n没能查实：开放时间$/);
  assert.equal(deliveryCandidate(state, '新写的回答。').openClaim, undefined);
});

test('phones run the same steps through one operation', () => {
  const request = deliveryOperation({ action: 'request', state: goal, observations, reason: 'ROUND_LIMIT' });
  assert.deepEqual(request, deliveryRequest(goal, observations, 'ROUND_LIMIT'));
  const state = deliveryOperation({ action: 'candidate', state: goal, reply: 'A', reason: 'ROUND_LIMIT', written: true });
  assert.equal(goalReply(state, 'A', 'zh'), 'A');
  assert.match(goalReply(deliveryOperation({ action: 'candidate', state: goal, reply: 'A', reason: 'ROUND_LIMIT', written: false }), 'A', 'zh'), /^A\n\n发送“继续”/, 'written from what was read so far, it can be gone on with');
  assert.equal(deliveryOperation({ action: 'fallback', reply: '停止', locale: 'zh' }), '停止');
  assert.throws(() => deliveryOperation({ action: 'check', state }));
  assert.deepEqual(['ROUND_LIMIT', 'CANCELLED'].map(isDeliveryLimit), [true, false]);
});

test('a fresh write-up at a limit cannot use a verdict for a different version', () => {
  const state = goalCandidate(startGoal('advice'), { reply: 'Draft 1\n[HIGH RISK: consequential advice]' });
  const pass = reviewGoal(state, '{"decision":"pass"}');
  for (const written of [false, true]) {
    const reused = deliveryCandidate(pass, 'Different answer', 'TOKEN_LIMIT', written);
    assert.equal(reused.independentReview.status, 'unavailable');
    assert.match(goalReply(reused, 'Different answer', 'en'), /Review not completed/);
  }
  const back = reviewGoal(state, '{"decision":"revise","problems":[{"problem":"Check the date."}]}');
  const limited = deliveryCandidate(back, 'Updated', 'TOKEN_LIMIT', false);
  assert.match(goalReply(limited, 'Updated', 'en'), /Check the date/);
});
