// Review 2026-11-07: the delivery check as the task space shows it. A task
// without a contract (a single fact) has no evaluation ledger; the check's
// requirements and cited evidence are its only structured approval record.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { evaluate } from './index.js';
import { startGoal, goalCandidate, reviewGoal, goalOperation, GOAL_LIMITS } from './goal.js';
import { executionScene } from './execution.js';
import { GOAL_REVIEW_LIMITS, normalizeGoalReview, goalReviewOf, goalReviewTally } from './goalReview.js';

const goal = '这个药一天要吃几次';
const candidate = (state = startGoal(goal, '', [], { modes: { intent: 'model' }, ok: true, value: { risk: 'high' } }), reply = '一天两次。') => goalCandidate(state, { reply, tools: ['route_task'] });
const verdict = (...problems) => JSON.stringify({ decision: problems.length ? 'revise' : 'pass', problems });
const PROBLEM = { statement: '一天两次', problem: '说明书写的是一天三次', basis: '说明书' };

test('what the reviewer objects to is shown as the open points of its card, and a passed review as passed', () => {
  const back = goalReviewOf(reviewGoal(candidate(), verdict(PROBLEM)), GOAL_LIMITS.corrections);
  assert.deepEqual(back, { v: 1, decision: 'continue', reason: 'INDEPENDENT_REVIEW_RETURNED', corrections: 1, correctionLimit: GOAL_LIMITS.corrections, explanation: PROBLEM.problem, independent: true,
    requirements: [{ text: '一天两次 → 说明书写的是一天三次', kind: 'response', status: 'missing', evidenceIds: [] }], omitted: 0 });
  assert.deepEqual(goalReviewTally(back), { total: 1, met: 0, missing: 1, unavailable: 0, evidence: 0, passed: false });
  assert.deepEqual(normalizeGoalReview(JSON.parse(JSON.stringify(back))), back, 'a valid review survives JSON and normalization unchanged');
  const passed = goalReviewOf(reviewGoal(candidate(), verdict()));
  assert.deepEqual([passed.decision, passed.independent, goalReviewTally(passed).passed], ['deliver', true, true]);
});

test('an Agent that goes on by itself is shown without a reviewer', () => {
  const review = goalOperation({ action: 'reviewSnapshot', state: candidate(startGoal('周日天气？'), '晴。\n[UNCERTAIN: 降雨概率]') });
  assert.deepEqual([review.decision, review.reason, review.explanation, 'independent' in review], ['continue', 'GOAL_INCOMPLETE', '降雨概率', false]);
});

test('reviewSnapshot is read-only, empty before any check, and matches the packaged phone core', () => {
  assert.equal(goalOperation({ action: 'reviewSnapshot', state: startGoal(goal) }), null, 'no check yet: nothing to show');
  const checked = reviewGoal(candidate(), verdict(PROBLEM));
  const before = JSON.stringify(checked);
  const review = goalOperation({ action: 'reviewSnapshot', state: checked });
  assert.equal(JSON.stringify(checked), before, 'the goal state is unchanged');
  const node = evaluate({ version: 1, op: 'goal', action: 'reviewSnapshot', state: checked });
  assert.equal(node.ok, true); assert.deepEqual(node.value, review);
  const context = vm.createContext({}, { codeGeneration: { strings: false, wasm: false } });
  vm.runInContext(readFileSync(new URL('./dist/agent-core.js', import.meta.url), 'utf8'), context);
  context.input = JSON.stringify({ version: 1, op: 'goal', action: 'reviewSnapshot', state: checked });
  assert.deepEqual(JSON.parse(vm.runInContext('MeloAgent.evaluate(input)', context)).value, review, 'Node and packaged phone core must match');
});

test('the normalizer bounds every field and turns malformed records into null without throwing', () => {
  const L = GOAL_REVIEW_LIMITS;
  const many = Array.from({ length: L.requirements + 3 }, (_, i) => ({ text: `要求 ${i} ` + 'x'.repeat(400), kind: i === 0 ? 'invented' : 'context', status: i === 0 ? 'done' : 'met',
    evidenceIds: Array.from({ length: L.evidence + 4 }, (_, j) => `id-${j}-` + 'y'.repeat(200)) }));
  const review = normalizeGoalReview({ v: 1, decision: 'partial', reason: 'not a code', corrections: 5, correctionLimit: 2, explanation: 'z'.repeat(1000), requirements: [...many, null, 'text', { text: '   ' }] });
  assert.equal(review.requirements.length, L.requirements);
  assert.equal(review.omitted, 3 + 3, 'rows beyond the limit are counted, not shown');
  assert.equal(review.requirements[0].kind, 'external_fact'); assert.equal(review.requirements[0].status, 'missing', 'unknown values never read as met');
  assert.ok(review.requirements.every(row => row.text.length <= L.text && row.evidenceIds.length === L.evidence && row.evidenceIds.every(id => id.length <= L.id)));
  assert.equal(review.reason, ''); assert.equal(review.explanation.length, L.explanation);
  for (const raw of [null, [], 'x', { v: 2, decision: 'complete' }, { v: 1, decision: 'approved' }, { v: 1, decision: 'complete', requirements: 'none' }]) {
    const value = normalizeGoalReview(raw);
    assert.ok(value === null || value.requirements.length === 0, JSON.stringify(raw));
  }
  const trap = { v: 1, decision: 'complete', get requirements() { throw new Error('getter trap'); } };
  assert.doesNotThrow(() => normalizeGoalReview(trap));
  assert.equal(normalizeGoalReview(trap), null);
});

test('the portable scene reducer keeps a normalized review on pipeline stages only', () => {
  const review = { v: 1, decision: 'complete', reason: 'GOAL_DELIVERY_SUPPORTED', requirements: [{ text: '明天的气温', kind: 'external_fact', status: 'met', evidenceIds: ['job-1:forecast'] }] };
  let scene = executionScene({ action: 'create', runId: 'r', chatId: 'c', query: 'q', at: 't0' });
  scene = executionScene({ action: 'event', scene, at: 't1', event: { id: 'goal-check:3', name: '核对任务交付', kind: 'pipeline', status: 'completed', output: '预报已读到', goalReview: review } });
  scene = executionScene({ action: 'event', scene, at: 't2', event: { id: 'job-1:forecast', name: 'open_url', kind: 'operation', status: 'completed', goalReview: review } });
  assert.deepEqual(scene.pipeline.find(row => row.id === 'goal-check:3').goalReview, normalizeGoalReview(review));
  assert.equal(scene.operations[0].goalReview, undefined, 'operations never carry a review');
  scene = executionScene({ action: 'event', scene, at: 't3', event: { id: 'goal-check:4', name: '核对任务交付', kind: 'pipeline', status: 'failed', goalReview: { v: 1, decision: 'approved' } } });
  assert.equal(scene.pipeline.find(row => row.id === 'goal-check:4').goalReview, undefined, 'a malformed review is dropped, the stage stays');
});

test('a saved headline cannot mark missing requirements or uncited external claims as passed', () => {
  for (const status of ['unavailable', 'missing', 'met']) {
    const review = normalizeGoalReview({ v: 1, decision: 'complete',
      requirements: [{ text: 'effect', kind: 'external_effect', status, evidenceIds: [] }] });
    assert.equal(goalReviewTally(review).passed, false);
  }
});

test('an unavailable review with no accepted problems does not get a pass in the task panel', () => {
  const review = goalReviewOf(reviewGoal(candidate(), '{"decision":"revise","problems":[]}'));
  assert.equal(goalReviewTally(review).passed, false);
  assert.equal(goalReviewTally(normalizeGoalReview({ ...review, requirements: [] })).passed, false);
});
