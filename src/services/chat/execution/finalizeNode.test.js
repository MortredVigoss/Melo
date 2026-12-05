// Unit tests for the finalize graph node in isolation (architecture B2-5).
// Before B2 this node was a closure inside runChatAgentExecutionGraph and
// could only be reached by running the whole turn; as a factory over the
// turn object it takes a fake turn and a graphState directly.
import test from 'node:test';
import assert from 'node:assert/strict';
import { GRAPH_END } from '../../../agentGraph.js';
import { createFinalizeNode } from './finalizeNode.js';
import { startGoal, goalCandidate, stopGoal, goalReply } from '../../../../shared/agent/goal.js';

function harness(overrides = {}) {
  const events = [];
  const turn = {
    background: false,
    config: {},
    createReply: async () => { throw new Error('finalize must not call the model without an uncertainty marker'); },
    env: {},
    isRemoteChannel: false,
    latestUserMessage: 'hi',
    modelOverrides: {},
    modelResponses: [],
    signal: undefined,
    sseEmitter: (type, value) => events.push({ type, value }),
    ...overrides,
  };
  return { finalize: createFinalizeNode(turn), events, turn };
}
const base = extra => ({ reply: 'Hello there.', intent: 'chat', activeAgentProfile: { model: '' }, ...extra });

test('finalize: a plain reply becomes the normalized reply, emits format start/end and the final reply_text', async () => {
  const { finalize, events } = harness();
  const out = await finalize(base({ memoryUsage: [{ id: 'm1' }] }));
  assert.equal(out.next, GRAPH_END);
  assert.equal(out.verificationRecord, null);
  assert.equal(out.normalizedReply.content, 'Hello there.');
  assert.equal(out.normalizedReply.viz, null);
  assert.deepEqual(out.normalizedReply.citations, []);
  assert.deepEqual(out.normalizedReply.memoryUsage, [{ id: 'm1' }]);
  assert.equal('modelResponses' in out.normalizedReply, false, 'no receipts → no modelResponses / usage keys');
  assert.deepEqual(events.map(e => [e.type, e.value.id ?? null, e.value.status ?? null]), [
    ['execution_event', 'reply:format', 'running'],
    ['execution_event', 'reply:format', 'completed'],
    ['reply_text', null, null],
  ]);
  assert.deepEqual(events.at(-1).value, { text: 'Hello there.', final: true });
});

test('finalize: a blank model reply is replaced by the channel-appropriate fallback', async () => {
  const desktop = await harness().finalize(base({ reply: '   ' }));
  assert.match(desktop.normalizedReply.content, /wasn't able to generate a response/);
  const remote = await harness({ isRemoteChannel: true, background: true }).finalize(base({ reply: '' }));
  assert.match(remote.normalizedReply.content, /generate a response/);
  assert.deepEqual(remote.normalizedReply.citations, [], 'remote channels never carry citation pins');
});

test('finalize: an aborted request throws its reason and never emits the final reply_text', async () => {
  const controller = new AbortController();
  const reason = new Error('user stopped');
  controller.abort(reason);
  const { finalize, events } = harness({ signal: controller.signal });
  await assert.rejects(() => finalize(base()), error => error === reason);
  assert.equal(events.some(e => e.type === 'reply_text'), false);
});

test('finalize: provider receipts are attached with priced usage; empty tool results are not', async () => {
  const receipts = [{ model: 'gpt-4', usage: { input_tokens: 10, output_tokens: 5 } }];
  const { finalize } = harness({ modelResponses: receipts });
  const out = await finalize(base({ toolResults: [], team: { id: 't' }, toolChain: { turns: 1 }, promptDiagnostics: { historyWindow: 4 } }));
  assert.equal(out.normalizedReply.modelResponses, receipts, 'the same receipts array the turn collected');
  assert.ok(out.normalizedReply.usage, 'usage is summarized from the receipts');
  assert.equal('toolResults' in out.normalizedReply, false, 'an empty toolResults array is not attached');
  assert.deepEqual(out.normalizedReply.team, { id: 't' });
  assert.deepEqual(out.normalizedReply.toolChain, { turns: 1 });
  assert.deepEqual(out.normalizedReply.promptDiagnostics, { historyWindow: 4 });
  const withTools = await harness().finalize(base({ toolResults: [{ id: 'r1' }] }));
  assert.deepEqual(withTools.normalizedReply.toolResults, [{ id: 'r1' }]);
});

test('finalize: completionForReply receives the reply text before normalization', async () => {
  let seen;
  const out = await harness().finalize(base({ reply: 'Done.', completionForReply: text => { seen = text; return { status: 'complete' }; } }));
  assert.equal(seen, 'Done.');
  assert.deepEqual(out.normalizedReply.completion, { status: 'complete' });
});

test('finalize: the final goal boundary removes rejected claims restored by notes before persistence and citation extraction', async () => {
  const draft = 'The court is booked. Rain chance is 5%.';
  const state = stopGoal(goalCandidate(startGoal('Check the weather and book the court'), { reply: draft, tools: ['open_url'] }));
  let storedText, calls = 0;
  const { finalize, events } = harness({ config: { replyLanguage: 'en' }, createReply: async () => { calls++; throw new Error('no additional request'); } });
  const out = await finalize(base({ reply: goalReply(state, draft, 'en'), replyNotes: draft,
    goalReplyForText: text => goalReply(state, text, 'en'),
    completionForReply: text => { storedText = text; return { outcome: 'unverified' }; },
  }));
  assert.equal(calls, 0);
  assert.doesNotMatch(out.normalizedReply.content, /court is booked|5%/);
  assert.equal(storedText, out.normalizedReply.content);
  assert.equal(events.at(-1).value.text, out.normalizedReply.content);
  assert.deepEqual(out.normalizedReply.citations, []);
});

// 2026-11-10 latency audit L3: the completion check judges the claim an answer
// flagged as uncertain against the turn's observations; finalize uses that
// verdict instead of sending one more model request.
const flaggedReply = '明天 15 到 19 度。降雨概率 10%。\n[UNCERTAIN: 降雨概率 10%]';
const factual = extra => base({ reply: flaggedReply, intent: 'factual', toolEvidence: [{ id: 'tool:1', tool: 'fetch_url', ok: true, text: 'probability_of_precipitation 10%' }], ...extra });
const counting = () => { let calls = 0; return { calls: () => calls, createReply: async () => { calls++; return JSON.stringify({ verdict: 'VERIFIED', evidenceId: 'tool:1', evidenceQuote: 'probability_of_precipitation 10%' }); } }; };

test('finalize: a claim the completion check verified needs no further request and no note', async () => {
  const model = counting();
  const out = await harness({ createReply: model.createReply }).finalize(factual({ claimReview: { claim: '降雨概率 10%', verdict: 'VERIFIED', originalClaim: '', correction: '', evidenceId: 'job-1:read' } }));
  assert.equal(model.calls(), 0);
  assert.equal(out.normalizedReply.content, '明天 15 到 19 度。降雨概率 10%。');
  assert.equal(out.verificationRecord, null);
});

test('finalize: a claim the completion check could not verify is withheld without a further request', async () => {
  const model = counting();
  const out = await harness({ createReply: model.createReply }).finalize(factual({ claimReview: { claim: '降雨概率 10%', verdict: 'UNVERIFIED', originalClaim: '', correction: '', evidenceId: '' } }));
  assert.equal(model.calls(), 0);
  assert.match(out.normalizedReply.content, /unverified/);
  assert.doesNotMatch(out.normalizedReply.content, /降雨概率 10%|15 到 19 度/);
});

// 2026-11-10 review of the merged check: the check reads the turn's observations only.
test('finalize: a claim the check could not verify still goes to the verifier when the answer drew on background context', async () => {
  const unverified = { claim: '降雨概率 10%', verdict: 'UNVERIFIED', originalClaim: '', correction: '', evidenceId: '' };
  for (const context of [{ memoryContext: '用户笔记：墨尔本明天降雨概率 10%。' }, { dynamicContext: '知识库：probability_of_precipitation 10%' }, { projectContext: '项目资料：降雨概率 10%' }]) {
    let seen = null, calls = 0;
    const out = await harness({ createReply: async request => { calls++; seen = JSON.stringify(request.messages); return JSON.stringify({ verdict: 'VERIFIED', evidenceId: 'context:' + ['memoryContext', 'dynamicContext', 'projectContext'].indexOf(Object.keys(context)[0]), evidenceQuote: Object.values(context)[0].slice(-8) }); } })
      .finalize(factual({ toolEvidence: [], claimReview: unverified, ...context }));
    assert.equal(calls, 1, 'the verifier reads the context the check never saw: ' + Object.keys(context)[0]);
    assert.match(seen, /background-context/);
    assert.doesNotMatch(out.normalizedReply.content, /未能核实/, 'a claim the context supports gets no note');
    assert.equal(out.normalizedReply.content, '明天 15 到 19 度。降雨概率 10%。');
  }
  // Blank context is no context: the check's verdict stands and nothing more is asked.
  const model = counting();
  const out = await harness({ createReply: model.createReply }).finalize(factual({ claimReview: unverified, memoryContext: '  ', dynamicContext: '', projectContext: undefined }));
  assert.equal(model.calls(), 0); assert.match(out.normalizedReply.content, /unverified/);
  assert.doesNotMatch(out.normalizedReply.content, /降雨概率 10%/);
  // A verified or corrected verdict is final whatever context exists.
  const settled = counting();
  await harness({ createReply: settled.createReply }).finalize(factual({ memoryContext: '用户笔记', claimReview: { claim: '降雨概率 10%', verdict: 'VERIFIED', originalClaim: '', correction: '', evidenceId: 'job-1:read' } }));
  assert.equal(settled.calls(), 0);
});

test('finalize: a correction from the completion check replaces the sentence and is recorded', async () => {
  const model = counting();
  const out = await harness({ createReply: model.createReply }).finalize(factual({ claimReview: { claim: '降雨概率 10%', verdict: 'CORRECTED', originalClaim: '降雨概率 10%。', correction: '降雨概率 20%。', evidenceId: 'job-1:read' } }));
  assert.equal(model.calls(), 0);
  assert.equal(out.normalizedReply.content, '明天 15 到 19 度。降雨概率 20%。');
  assert.deepEqual(out.verificationRecord, { verdict: 'CORRECTED', claim: '降雨概率 10%', correction: '降雨概率 20%。' });
});

test('finalize: without a check verdict for this claim the verifier still runs once', async () => {
  for (const claimReview of [undefined, { claim: '另一句话', verdict: 'VERIFIED', originalClaim: '', correction: '', evidenceId: 'x' }]) {
    const model = counting();
    const out = await harness({ createReply: model.createReply }).finalize(factual({ claimReview }));
    assert.equal(model.calls(), 1, JSON.stringify(claimReview));
    assert.equal(out.normalizedReply.content, '明天 15 到 19 度。降雨概率 10%。');
  }
  // A turn that asks for no verification ignores a verdict as before.
  const model = counting();
  const out = await harness({ createReply: model.createReply }).finalize(factual({ intent: 'chat', claimReview: { claim: '降雨概率 10%', verdict: 'UNVERIFIED', originalClaim: '', correction: '', evidenceId: '' } }));
  assert.equal(model.calls(), 0);
  assert.doesNotMatch(out.normalizedReply.content, /未能核实/);
});

test('finalize: a failed standalone verifier updates the receipt and cannot restore the draft through notes', async () => {
  let state = { ...startGoal('Check the rain forecast'), decision: 'complete', phase: 'finished',
    requirements: [{ text: 'Forecast page read', kind: 'external_fact', status: 'met', evidenceIds: ['read'] }] };
  let calls = 0, rejections = 0;
  const h = harness({ config: { replyLanguage: 'en' }, createReply: async () => { calls++; return JSON.stringify({ verdict: 'UNVERIFIED', correction: '', evidenceId: '' }); } });
  const out = await h.finalize(factual({ replyNotes: 'Rain chance is 10%.',
    rejectClaimForReply: () => { rejections++; state = stopGoal(state, 'GOAL_CLAIM_UNVERIFIED'); },
    goalReplyForText: text => goalReply(state, text, 'en'),
    completionForReply: () => ({ outcome: state.decision, reason: state.reason }),
  }));
  assert.equal(calls, 1, 'the existing verifier is the only request');
  assert.equal(rejections, 1);
  assert.deepEqual(out.normalizedReply.completion.outcome, 'partial');
  assert.equal(out.normalizedReply.completion.reason, 'GOAL_CLAIM_UNVERIFIED');
  assert.equal(state.requirements[0].status, 'met', 'verified work stays in the receipt');
  assert.equal(state.requirements.at(-1).status, 'missing');
  assert.doesNotMatch(out.normalizedReply.content, /10%|15 到 19/);
  assert.match(out.normalizedReply.content, /unverified/);
});

test('finalize: a withdrawn draft keeps its existing claim verdict event without another model request', async () => {
  const model = counting();
  const h = harness({ createReply: model.createReply });
  const out = await h.finalize(factual({ reply: 'The task is incomplete.', claimReview: { claim: '降雨概率 10%', verdict: 'UNVERIFIED', evidenceId: '' } }));
  assert.equal(model.calls(), 0);
  assert.doesNotMatch(out.normalizedReply.content, /10%/);
  assert.deepEqual(h.events.filter(event => event.value?.id === 'claim:verdict').map(event => [event.value.status, event.value.outputMessageId]), [['failed', 'output.claimUnverified']]);
});

test('finalize: the verdict on the uncertain sentence is recorded as a stage of the run', async () => {
  // 2026-11-10 agent audit, second pass: the verdict changed the reply and the task space showed nothing of it.
  const { runtimeMessage } = await import('../../../../shared/agent/runtimeMessages.js');
  const stage = async (verdict, extra = {}) => {
    const h = harness({ createReply: counting().createReply });
    await h.finalize(factual({ claimReview: { claim: '降雨概率 10%', verdict, originalClaim: '', correction: '', evidenceId: verdict === 'UNVERIFIED' ? '' : 'job-1:read', ...extra } }));
    return h.events.filter(event => event.type === 'execution_event' && event.value.id === 'claim:verdict').map(event => event.value);
  };
  assert.deepEqual(await stage('VERIFIED'), [{ kind: 'pipeline', id: 'claim:verdict', module: 'compute', messageId: 'stage.claimCheck', status: 'completed', outputMessageId: 'output.claimVerified' }]);
  assert.deepEqual((await stage('CORRECTED', { originalClaim: '降雨概率 10%。', correction: '降雨概率 20%。' })).map(row => [row.status, row.outputMessageId]), [['completed', 'output.claimCorrected']]);
  assert.deepEqual((await stage('UNVERIFIED')).map(row => [row.status, row.outputMessageId]), [['failed', 'output.claimUnverified']]);
  // A reply without a flagged sentence has no such stage.
  const plain = harness();
  await plain.finalize(base());
  assert.equal(plain.events.some(event => event.value?.id === 'claim:verdict'), false);
  // The stage and its three outcomes have words in every interface language.
  for (const id of ['stage.claimCheck', 'output.claimVerified', 'output.claimCorrected', 'output.claimUnverified']) for (const locale of ['zh', 'en', 'ja', 'ko', 'es']) assert.notEqual(runtimeMessage(id, locale), id, `${id} ${locale}`);
});
