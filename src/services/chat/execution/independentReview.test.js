import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runIndependentReview } from './independentReview.js';
import { createRequestContext } from '../../../runtime/requestContext.js';
import { runWithRequestContext } from '../../../runtime/requestScope.js';
import { createRunBudget } from '../../../runtime/runBudget.js';
import { createTurnEffects } from '../../../runtime/turnEffects.js';
import { startGoal, goalCandidate, goalReviewRequest, reviewGoal, amendGoal, stopGoal, goalReply } from '../../../../shared/agent/goal.js';
import { deliveryCandidate, deliveryReply } from '../../../../shared/agent/limitDelivery.js';
import { INDEPENDENT_REVIEW_RULES, URGENT_MARKER, readUrgentMarker } from '../../../../shared/agent/independentReview.js';
import { runtimeMessage } from '../../../../shared/agent/runtimeMessages.js';

const config = { replyLanguage: 'en', authMode: 'unset', apiKey: '', baseUrl: '', model: 'opaque', toolCalling: 'legacy' };
const request = { systemPrompt: 'Judge the answer.', messages: [{ role: 'user', content: '{"candidate":"SECRET ANSWER"}' }] };
const review = async ({ budget = null, reply = () => 'VERDICT', judge = text => text === 'VERDICT' ? { decision: 'deliver' } : null, signal } = {}) => {
  const events = []; let requests = 0;
  const effects = createTurnEffects();
  const context = Object.freeze({ ...createRequestContext({ requestId: 'r', chatId: 'c', signal }), ...(budget ? { budget } : {}), turnEffects: effects,
    turnBinding: { role: 'main', project: null, taskId: null }, capabilityScope: Object.freeze({ agentId: 'main', legacy: true, capabilities: null, source: 'legacy-unit-fixture' }) });
  const text = await runWithRequestContext(context, () => runIndependentReview({ request, judge, round: 1, config, signal, chatId: 'c',
    replyFn: async options => { requests++; return reply(options); }, sseEmitter: (type, event) => events.push(event) }));
  return { text, requests, effects, rows: events.filter(event => event.id === 'internal:901') };
};

test('one request with no tools; its row says what the verdict means, not the raw text', async () => {
  let seen;
  const r = await review({ reply: options => { seen = options; return 'VERDICT'; } });
  assert.equal(r.text, 'VERDICT'); assert.equal(r.requests, 1);
  assert.ok(!seen.functionTools?.length && !seen.nativeWebSearchEnabled && !seen.workspacePath);
  assert.equal(r.effects.active, false, 'a reader does not tighten the repeat rules of the lead');
  assert.deepEqual(r.rows.map(row => row.status), ['running', 'completed']);
  assert.ok(!JSON.stringify(r.rows).includes('SECRET ANSWER') && !JSON.stringify(r.rows).includes('VERDICT'));
});

test('without a share of the budget it does not start and spends nothing', async () => {
  const r = await review({ budget: createRunBudget({ overrides: { maxInputTokens: 61000 } }) });
  assert.equal(r.text, null); assert.equal(r.requests, 0); assert.equal(r.rows.at(-1).status, 'failed');
});

test('a failed request and a tool call instead of a verdict are never repeated', async () => {
  for (const reply of [() => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); }, () => '<tool_call>{"id":"x","name":"file_write","arguments":{}}</tool_call>']) {
    const r = await review({ reply });
    assert.equal(r.text, null); assert.equal(r.requests, 1);
  }
});

const goal = 'Which clause applies?';
const candidate = (state, extra = {}) => goalCandidate(state, { reply: 'Clause four applies.', context: { messages: [{ role: 'user', content: goal }] }, independentReview: true, ...extra });
const isIndependent = state => goalReviewRequest(state).systemPrompt.includes(INDEPENDENT_REVIEW_RULES);

test('the shared rules: pending, returned, unavailable', () => {
  const waiting = candidate(startGoal(goal));
  assert.equal(waiting.phase, 'checking'); assert.ok(isIndependent(waiting));
  assert.equal(goalCandidate(startGoal(goal), { reply: 'x' }).decision, 'deliver', 'an ordinary answer is not checked');
  const returned = reviewGoal(waiting, JSON.stringify({ decision: 'revise', problems: [{ statement: 'Clause four applies.', problem: 'The exception is missing.' }], urgent: true }));
  assert.equal(returned.phase, 'working'); assert.equal(returned.corrections, 1); assert.equal(returned.independentReview.status, 'returned'); assert.equal(returned.urgent, true);
  assert.equal(candidate(amendGoal(returned, 'And the deadline?')).independentReview.status, 'pending', 'every new answer is reviewed');
  assert.equal(goalCandidate(returned, { reply: 'New answer.' }).phase, 'checking', 'high risk holds for the turn, whatever the host passes later');
  // A host without a reviewer of its own reports a failed review through `stop`.
  const failed = stopGoal(waiting);
  assert.equal(failed.decision, 'deliver');
  assert.equal(goalReply(failed, 'Clause four applies.', 'en'), `Clause four applies.\n\n${runtimeMessage('answerNotReviewed', 'en')}`);
  assert.equal(goalReply(failed, goalReply(failed, 'Clause four applies.', 'en'), 'en').split('Clause four').length, 2);
});

test('an answer delivered at a limit was not reviewed independently, and says so', () => {
  const done = deliveryCandidate(candidate(startGoal(goal)), 'Clause four applies.', 'ROUND_LIMIT');
  assert.equal(done.phase, 'finished');
  assert.ok(deliveryReply(done, 'Clause four applies.', 'en').includes(runtimeMessage('answerNotReviewed', 'en')));
});

test('the marker is held back while it may still be one, and only counts as the first text', () => {
  assert.equal(readUrgentMarker('[URG').pending, true); assert.equal(readUrgentMarker('').pending, false);
  assert.deepEqual(readUrgentMarker(`\n${URGENT_MARKER}\nCall now.`), { urgent: true, pending: false, text: 'Call now.' });
  assert.equal(readUrgentMarker(`See ${URGENT_MARKER}.`).urgent, false);
});
