// The independent review of a high-risk answer, through the whole chat graph with a scripted model.
import { removeTraceFixtureHome } from '../../testSupport/traceFixtureHome.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

await test('independent review stays inside its fixture home', async t => {
  const home = mkdtempSync(join(tmpdir(), 'melo-independent-review-'));
  const oldHome = process.env.MELO_HOME, oldCalling = process.env.MELO_FUNCTION_CALLING;
  process.env.MELO_HOME = home; process.env.MELO_FUNCTION_CALLING = 'legacy';
  t.after(async () => {
    await removeTraceFixtureHome(home);
    if (oldHome === undefined) delete process.env.MELO_HOME; else process.env.MELO_HOME = oldHome;
    if (oldCalling === undefined) delete process.env.MELO_FUNCTION_CALLING; else process.env.MELO_FUNCTION_CALLING = oldCalling;
  });
  const { runChatAgentExecutionGraph } = await import('./chatExecutionRunner.js');
  const { saveState } = await import('../../state/stateStore.js');
  const { bootstrapBuiltinTools } = await import('../../tools/registry.js');
  const { runtimeMessage } = await import('../../../shared/agent/runtimeMessages.js');
  const { URGENT_MARKER, INDEPENDENT_REVIEW_RULES } = await import('../../../shared/agent/independentReview.js');
  bootstrapBuiltinTools();
  const urgentHelp = runtimeMessage('urgentHelp', 'en'), notReviewed = runtimeMessage('answerNotReviewed', 'en');
  const verdict = (decision, extra = {}) => JSON.stringify({ decision, evaluationValid: true, needsEvaluation: false, turnKind: 'answer',
    reasonType: decision === 'complete' ? 'self_contained' : 'fulfilled', reason: 'Judged.', requirements: [{ text: 'answer', kind: 'response', status: decision === 'complete' ? 'met' : 'missing', evidenceIds: [] }], ...extra });
  const RISKY = 'What does the law say about ending a rental contract early?', ORDINARY = 'Explain why the sky is blue.';
  let serial = 0;

  // `script(kind, n, request)` answers the n-th request of its kind: lead, review (independent) or check (ordinary).
  async function run({ goal, script, tools = ['local-files'], budget = {}, onUrgentNotice, stream = false, earlier = [] }) {
    const id = `review-${++serial}`, calls = [], events = [], order = [], deltas = [], notices = [];
    const chat = { id, title: 'fixture', mode: 'chat', projectId: null, agentId: 'main', messages: [...earlier, { id: 'u', role: 'user', content: goal }], sessionMemory: [] };
    const state = { projects: [], chats: [chat], tasks: [], approvals: [], artifacts: [], commandRuns: [], externalConnectors: [],
      agentProfiles: { main: { id: 'main', name: 'Fixture', model: 'opaque', tools, skills: [], channels: {}, collaboration: { canDelegate: false } } }, projectAgentOverrides: {},
      settings: { selectedProjectId: null, selectedChatId: id, selectedAgentId: 'main', activeMode: 'chat', promptHistory: [] } };
    await saveState(state);
    const counts = {};
    const result = await runChatAgentExecutionGraph({ config: { replyLanguage: 'en', authMode: 'unset', apiKey: '', baseUrl: '', model: 'opaque', toolCalling: 'legacy' }, state, chat,
      workspace: { rootPath: home, exists: true, entries: [], filePaths: [], fileCount: 0, commandTemplates: [], commandRuns: [] }, connectors: [], skills: [], latestUserMessage: goal, agentId: 'main',
      ...(stream ? { onDelta: async chunk => { order.push('delta'); deltas.push(chunk.text); } } : {}),
      onUrgentNotice: async text => { order.push('notice'); notices.push(text); await onUrgentNotice?.(text); },
      sseEmitter: (type, event) => events.push({ type, ...event }),
      _dependencies: { getEmbedding: async () => null, createReply: async request => {
        const kind = request.systemPrompt.includes(INDEPENDENT_REVIEW_RULES.trim()) ? 'review' : request.systemPrompt.startsWith("You are Melo's task completion checker") ? 'check' : 'lead';
        counts[kind] = (counts[kind] || 0) + 1; calls.push({ kind, request }); order.push(kind);
        const reply = await script(kind, counts[kind], request);
        if (stream && kind === 'lead') for (let end = 4; end < reply.length + 4; end += 4) await request.onDelta?.({ text: reply.slice(0, end), delta: reply.slice(end - 4, end) });
        return reply;
      } } });
    return { reply: result.normalizedReply.content, completion: result.normalizedReply.completion, calls, counts, events, order, deltas, notices,
      row: name => events.filter(event => event.kind === 'pipeline' && event.role === name) };
  }

  await t.test('a high-risk answer is reviewed once, by a reader of its own, in place of the ordinary check', async () => {
    const r = await run({ goal: RISKY, script: kind => kind === 'lead' ? 'Usually with written notice. PRIVATE-DRAFT-END' : verdict('complete') });
    assert.deepEqual(r.counts, { lead: 1, review: 1 }, 'the review replaces the check: no request is added');
    const { request } = r.calls.find(call => call.kind === 'review');
    assert.equal(request.purpose, 'independent-review');
    assert.ok(!request.functionTools?.length && !request.tools?.length && !request.nativeWebSearchEnabled, 'read-only');
    const input = request.messages.map(row => row.content).join('\n');
    assert.ok(input.includes(RISKY) && input.includes('Usually with written notice.'), 'it sees the goal and the answer');
    assert.equal(request.messages.length, 1, 'and none of the lead\'s own rounds');
    assert.match(r.reply, /Usually with written notice/); assert.ok(!r.reply.includes(notReviewed)); assert.ok(!r.reply.includes(urgentHelp));
    assert.equal(r.completion.outcome, 'completed');
    const rows = r.row('review');
    assert.equal(rows[0].status, 'running'); assert.equal(rows.at(-1).status, 'completed'); assert.match(rows.at(-1).output, /passed/);
    assert.ok(!rows.some(row => /"decision"|"goal"/.test(`${row.input || ''}${row.output || ''}`)), 'the row never shows the raw verdict or prompt');
    assert.equal(r.events.filter(event => event.goalReview).at(-1).goalReview.independent, true);
  });

  await t.test('a failed review sends the answer back; the corrected answer is reviewed and delivered', async () => {
    const r = await run({ goal: RISKY, script: (kind, n) => kind === 'lead' ? (n === 1 ? 'You can always leave at once.' : 'You normally need to give notice.')
      : n === 1 ? verdict('continue', { nextStep: 'Correct the statement that one can always leave at once.', reason: 'Overstated.' }) : verdict('complete') });
    assert.deepEqual(r.counts, { lead: 2, review: 2 });
    assert.ok(JSON.stringify(r.calls[2].request.messages).includes('Correct the statement'), 'the lead reads what to correct');
    assert.match(r.reply, /normally need to give notice/); assert.ok(!r.reply.includes('always leave at once'));
  });

  await t.test('reviews that keep failing stop at the correction limit and withhold the answer', async () => {
    const r = await run({ goal: RISKY, script: (kind, n) => kind === 'lead' ? `Wrong claim number ${n}.` : verdict('continue', { nextStep: 'Correct the claim.' }) });
    assert.deepEqual(r.counts, { lead: 3, review: 3 });
    assert.ok(!r.reply.includes('Wrong claim')); assert.notEqual(r.completion.outcome, 'completed');
  });

  for (const [name, failure] of [['fails', () => { throw new Error('connection lost'); }], ['returns no verdict', () => 'I think it is fine.']]) {
    await t.test(`a reviewer that ${name}: the ordinary check decides, the user gets the answer with a note, and nobody asks again`, async () => {
      const r = await run({ goal: RISKY, script: kind => kind === 'lead' ? 'Usually with written notice.' : kind === 'review' ? failure() : verdict('complete') });
      assert.deepEqual(r.counts, { lead: 1, review: 1, check: 1 });
      assert.ok(r.reply.startsWith(notReviewed)); assert.match(r.reply, /Usually with written notice/);
      assert.equal(r.reply.split(notReviewed).length, 2, 'said once'); assert.equal(r.row('review').at(-1).status, 'failed');
    });
  }

  await t.test('an answer that needs no check: reviewed when the risk is high, delivered with the note when the reviewer cannot run', async () => {
    const goal = `Without using any tools: ${RISKY}`;
    const passed = await run({ goal, script: kind => kind === 'lead' ? 'Usually with written notice.' : verdict('complete') });
    assert.deepEqual(passed.counts, { lead: 1, review: 1 }); assert.ok(!passed.reply.includes(notReviewed));
    const corrected = await run({ goal, script: (kind, n) => kind === 'lead' ? `Answer ${n}.` : n === 1 ? verdict('continue', { nextStep: 'State the condition.' }) : verdict('complete') });
    assert.deepEqual(corrected.counts, { lead: 2, review: 2 }); assert.match(corrected.reply, /Answer 2/);
    const failed = await run({ goal, script: kind => { if (kind === 'lead') return 'Usually with written notice.'; throw new Error('connection lost'); } });
    assert.deepEqual(failed.counts, { lead: 1, review: 1 }); assert.ok(failed.reply.startsWith(notReviewed)); assert.match(failed.reply, /Usually with written notice/);
    assert.equal(failed.completion.outcome, 'completed');
  });

  await t.test('an ordinary task makes no extra request and reads as before', async () => {
    const checked = await run({ goal: ORDINARY, script: kind => kind === 'lead' ? 'Short waves scatter more.' : verdict('complete') });
    assert.deepEqual(checked.counts, { lead: 1, check: 1 });
    assert.ok(!checked.calls[0].request.systemPrompt.includes(URGENT_MARKER) && !JSON.stringify(checked.calls[0].request.messages).includes(URGENT_MARKER));
    assert.equal(checked.reply, 'Short waves scatter more.'); assert.equal(checked.row('review').length, 0);
    const unchecked = await run({ goal: `Without using any tools: ${ORDINARY}`, script: () => 'Short waves scatter more.' });
    assert.deepEqual(unchecked.counts, { lead: 1 });
  });

  await t.test('risk that only shows while the answer is written or checked is reviewed too', async () => {
    const raise = '<tool_call>' + JSON.stringify({ id: 'r', name: 'raise_risk', arguments: { reason: 'Serious consequences.' } }) + '</tool_call>';
    const lead = await run({ goal: ORDINARY, script: (kind, n) => kind === 'lead' ? (n === 1 ? raise : 'Short waves scatter more.') : verdict('complete') });
    assert.deepEqual(lead.counts, { lead: 2, review: 1 });
    const checked = await run({ goal: ORDINARY, script: kind => kind === 'lead' ? 'Short waves scatter more.' : verdict('complete', kind === 'check' ? { risk: 'high' } : {}) });
    assert.deepEqual(checked.counts, { lead: 1, check: 1, review: 1 }); assert.ok(!checked.reply.includes(notReviewed)); assert.match(checked.reply, /Short waves/);
    const failed = await run({ goal: ORDINARY, script: kind => { if (kind === 'review') throw new Error('connection lost'); return kind === 'lead' ? 'Short waves scatter more.' : verdict('complete', { risk: 'high' }); } });
    assert.deepEqual(failed.counts, { lead: 1, check: 1, review: 1 }); assert.ok(failed.reply.startsWith(notReviewed)); assert.equal(failed.completion.outcome, 'completed', 'the passed check still counts');
  });

  await t.test('follow-ups in a high-risk topic: the review replaces the check, and an acknowledgement is not reviewed', async () => {
    const earlier = [{ id: 'a', role: 'user', content: RISKY }, { id: 'b', role: 'assistant', content: 'Usually with written notice in the rental contract.' }];
    const followUp = await run({ goal: 'Shorten your answer about ending the rental contract.', earlier, script: kind => kind === 'lead' ? 'With written notice.' : verdict('complete') });
    assert.deepEqual(followUp.counts, { lead: 1, review: 1 }, 'no request more than an ordinary follow-up');
    const thanks = await run({ goal: 'thanks', earlier, script: kind => kind === 'lead' ? 'You are welcome.' : verdict('complete') });
    assert.ok(!thanks.counts.review); assert.ok(!thanks.reply.includes(notReviewed));
  });

  await t.test('possible immediate danger: the advice to get help is shown first, the review comes after it', async () => {
    const r = await run({ goal: RISKY, stream: true, script: kind => kind === 'lead' ? `${URGENT_MARKER}\nMove to a safe place first.` : verdict('complete', { urgent: true }) });
    assert.equal(r.deltas[0], urgentHelp, 'the first thing on screen');
    assert.ok(r.deltas.every(text => text.startsWith(urgentHelp) && !text.includes('URGENT')), 'it stays on top and the marker never shows');
    assert.ok(r.order.indexOf('notice') < r.order.indexOf('review') && r.notices.length === 1);
    assert.ok(r.reply.startsWith(urgentHelp)); assert.equal(r.reply.split(urgentHelp).length, 2); assert.match(r.reply, /Move to a safe place first/); assert.ok(!r.reply.includes(URGENT_MARKER));
  });

  await t.test('the advice survives an answer that is withheld, and a channel that cannot send it early', async () => {
    const r = await run({ goal: RISKY, onUrgentNotice: async () => { throw new Error('offline'); }, script: (kind, n) => kind === 'lead' ? `${n === 1 ? `${URGENT_MARKER}\n` : ''}Wrong claim ${n}.` : verdict('continue', { nextStep: 'Correct it.' }) });
    assert.ok(r.reply.startsWith(urgentHelp)); assert.ok(!r.reply.includes('Wrong claim'));
  });

  await t.test('a danger only the reviewer noticed is still put above the answer', async () => {
    const r = await run({ goal: RISKY, script: kind => kind === 'lead' ? 'A calm answer.' : verdict('complete', { urgent: true }) });
    assert.ok(r.reply.startsWith(urgentHelp)); assert.match(r.reply, /A calm answer/); assert.equal(r.notices.length, 1);
  });
});
