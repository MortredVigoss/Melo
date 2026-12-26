// Unit tests for the finalize graph node in isolation (architecture B2-5).
// Before B2 this node was a closure inside runChatAgentExecutionGraph and
// could only be reached by running the whole turn; as a factory over the
// turn object it takes a fake turn and a graphState directly.
import test from 'node:test';
import assert from 'node:assert/strict';
import { GRAPH_END } from '../../../agentGraph.js';
import { createFinalizeNode } from './finalizeNode.js';
import { startGoal, goalCandidate, goalReply } from '../../../../shared/agent/goal.js';

function harness(overrides = {}) {
  const events = [];
  const turn = {
    background: false,
    config: {},
    createReply: async () => { throw new Error('finalize asks no model'); },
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

test('finalize: the notes of the host follow the answer, once, in the text that is stored, shown and judged', async () => {
  const draft = 'The court opens at nine. Rain chance is 5%.\n[UNCERTAIN: whether it can be booked online]';
  const state = goalCandidate(startGoal('Check the weather and book the court'), { reply: draft });
  let judged;
  const { finalize, events } = harness({ config: { replyLanguage: 'en' } });
  const out = await finalize(base({ reply: goalReply(state, draft, 'en'), goalReplyForText: text => goalReply(state, text, 'en'),
    completionForReply: text => { judged = text; return { status: 'complete' }; } }));
  const { content } = out.normalizedReply;
  assert.ok(content.startsWith('The court opens at nine. Rain chance is 5%.'), content);
  assert.equal(content.split('whether it can be booked online').length, 2, 'said once');
  assert.doesNotMatch(content, /UNCERTAIN/);
  assert.equal(judged, content);
  assert.equal(events.at(-1).value.text, content);
});

test('finalize: a reply written without the tool loop never shows the marker, and its open point is said', async () => {
  const { finalize } = harness({ latestUserMessage: '明天天气？' });
  const out = await finalize(base({ reply: '明天 15 到 19 度。\n[UNCERTAIN: 降雨概率]' }));
  assert.equal(out.normalizedReply.content, '明天 15 到 19 度。\n\n没能查实：降雨概率');
});
