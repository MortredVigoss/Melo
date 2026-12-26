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
  const { beginSupplements, readSupplements, addSupplement, endSupplements } = await import('./supplements.js');
  const { saveState } = await import('../../state/stateStore.js');
  const { bootstrapBuiltinTools } = await import('../../tools/registry.js');
  const { runtimeMessage } = await import('../../../shared/agent/runtimeMessages.js');
  bootstrapBuiltinTools();
  const urgentHelp = runtimeMessage('urgentHelp', 'en'), notReviewed = runtimeMessage('answerNotReviewed', 'en'), doubts = runtimeMessage('reviewDoubts', 'en');
  const PASS = JSON.stringify({ decision: 'pass', problems: [] }), OBJECTION = 'A notice period applies. Correct the statement.';
  const revise = (extra = {}) => JSON.stringify({ decision: 'revise', problems: [{ statement: 'You can always leave at once.', problem: OBJECTION, basis: 'Tenancy law' }], ...extra });
  // The lead says it itself: a line at the end of an answer whose mistakes could do serious harm, one at the top when someone may be in danger.
  const URGENT_MARKER = '[URGENT]', risky = text => `${text}\n[HIGH RISK: legal position]`;
  const RISKY = 'What does the law say about ending a rental contract early?', ORDINARY = 'Explain why the sky is blue.';
  let serial = 0;

  // `script(kind, n, request)` answers the n-th request of its kind: lead or review.
  async function run({ goal, script, tools = ['local-files'], budget = {}, onUrgentNotice, stream = false, earlier = [], amend = false }) {
    const id = `review-${++serial}`, calls = [], events = [], order = [], deltas = [], notices = [];
    const chat = { id, title: 'fixture', mode: 'chat', projectId: null, agentId: 'main', messages: [...earlier, { id: 'u', role: 'user', content: goal }], sessionMemory: [] };
    const state = { projects: [], chats: [chat], tasks: [], approvals: [], artifacts: [], commandRuns: [], externalConnectors: [],
      agentProfiles: { main: { id: 'main', name: 'Fixture', model: 'opaque', tools, skills: [], channels: {}, collaboration: { canDelegate: false } } }, projectAgentOverrides: {},
      settings: { selectedProjectId: null, selectedChatId: id, selectedAgentId: 'main', activeMode: 'chat', promptHistory: [] } };
    await saveState(state);
    const counts = {};
    if (amend) {
      const active = beginSupplements(id);
      t.after(() => endSupplements(id, active));
      readSupplements(id, {}, async text => ({ text, ok: true, modes: { intent: 'model' }, value: { risk: 'high' } }));
    }
    const result = await runChatAgentExecutionGraph({ config: { replyLanguage: 'en', authMode: 'unset', apiKey: '', baseUrl: '', model: 'opaque', toolCalling: 'legacy' }, state, chat,
      workspace: { rootPath: home, exists: true, entries: [], filePaths: [], fileCount: 0, commandTemplates: [], commandRuns: [] }, connectors: [], skills: [], latestUserMessage: goal, agentId: 'main',
      ...(stream ? { onDelta: async chunk => { order.push('delta'); deltas.push(chunk.text); } } : {}),
      onUrgentNotice: async text => { order.push('notice'); notices.push(text); await onUrgentNotice?.(text); },
      sseEmitter: (type, event) => events.push({ type, ...event }),
      _dependencies: { getEmbedding: async () => null, createReply: async request => {
        const kind = request.purpose === 'independent-review' ? 'review' : 'lead';
        counts[kind] = (counts[kind] || 0) + 1; calls.push({ kind, request }); order.push(kind);
        if (amend && kind === 'lead' && counts.lead === 1) assert.ok(addSupplement(id, RISKY));
        const reply = await script(kind, counts[kind], request);
        if (stream && kind === 'lead') for (let end = 4; end < reply.length + 4; end += 4) await request.onDelta?.({ text: reply.slice(0, end), delta: reply.slice(end - 4, end) });
        return reply;
      } } });
    return { reply: result.normalizedReply.content, completion: result.normalizedReply.completion, calls, counts, events, order, deltas, notices,
      row: name => events.filter(event => event.kind === 'pipeline' && event.role === name) };
  }

  await t.test('a high-risk answer is read once by a reviewer of its own before it is delivered', async () => {
    const r = await run({ goal: RISKY, script: kind => kind === 'lead' ? risky('Usually with written notice. PRIVATE-DRAFT-END') : PASS });
    assert.deepEqual(r.counts, { lead: 1, review: 1 });
    const { request } = r.calls.find(call => call.kind === 'review');
    assert.equal(request.purpose, 'independent-review');
    assert.ok(!request.functionTools?.length && !request.tools?.length && !request.nativeWebSearchEnabled, 'this turn has no reading tool, so the reviewer has none');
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

  await t.test('a named problem sends the answer back once; only that problem is looked at again, and the corrected answer is delivered', async () => {
    const r = await run({ goal: RISKY, script: (kind, n) => kind === 'lead' ? risky(n === 1 ? 'You can always leave at once.' : 'You normally need to give notice.') : n === 1 ? revise() : '{"open":[]}' });
    assert.deepEqual(r.counts, { lead: 2, review: 2 });
    const second = r.calls.filter(call => call.kind === 'review')[1].request;
    assert.deepEqual(Object.keys(JSON.parse(second.messages[0].content.slice(second.messages[0].content.indexOf('{')))), ['request', 'points', 'answer'], 'the point and the corrected answer, nothing to review from the start');
    assert.ok(JSON.stringify(r.calls[2].request.messages).includes(OBJECTION), 'the lead reads what the reviewer objects to');
    assert.match(r.reply, /normally need to give notice/); assert.ok(!r.reply.includes('always leave at once') && !r.reply.includes(doubts));
    const views = r.events.filter(event => /^goal-check:/.test(event.id) && event.goalReview).map(event => event.goalReview);
    assert.deepEqual(views.map(view => view.requirements.map(row => row.status)), [['missing'], []], 'the task space shows what was objected to, and that it is settled');
    assert.ok(views[0].requirements[0].text.includes(OBJECTION));
  });

  await t.test('a reviewer that goes on objecting never withholds the answer: it is delivered with the objection', async () => {
    const r = await run({ goal: RISKY, script: (kind, n) => kind === 'lead' ? risky(`Answer number ${n}.`) : n === 1 ? revise() : '{"open":[1]}' });
    assert.deepEqual(r.counts, { lead: 2, review: 2 });
    assert.ok(r.reply.startsWith('Answer number 2.') && r.reply.includes(doubts) && r.reply.includes(OBJECTION), r.reply);
    assert.equal(r.completion.outcome, 'completed');
  });

  for (const [name, failure] of [['fails', () => { throw new Error('connection lost'); }], ['returns no verdict', () => 'I think it is fine.']]) {
    await t.test(`a reviewer that ${name}: the user gets the answer with a note, and nobody asks again`, async () => {
      const r = await run({ goal: RISKY, script: kind => kind === 'lead' ? risky('Usually with written notice.') : failure() });
      assert.deepEqual(r.counts, { lead: 1, review: 1 });
      assert.ok(r.reply.startsWith('Usually with written notice.') && r.reply.endsWith(notReviewed), r.reply);
      assert.equal(r.reply.split(notReviewed).length, 2, 'said once'); assert.equal(r.row('review').at(-1).status, 'failed');
      assert.equal(r.completion.outcome, 'completed');
    });
  }

  await t.test('an invalid recheck shows both the incomplete review and the earlier objection', async () => {
    const r = await run({ goal: RISKY, script: (kind, n) => kind === 'lead' ? risky('Draft ' + n) : n === 1 ? revise() : '{"open":["1"]}' });
    assert.deepEqual(r.counts, { lead: 2, review: 2 });
    assert.equal(r.row('review').at(-1).status, 'failed');
    for (const text of ['Draft 2', notReviewed, OBJECTION]) assert.ok(r.reply.includes(text), text);
  });

  await t.test('an ordinary turn that becomes high risk is reviewed without an answer marker', async () => {
    const r = await run({ goal: ORDINARY, amend: true, script: (kind, n) => kind === 'review' ? PASS : 'Draft ' + n });
    assert.deepEqual(r.counts, { lead: 2, review: 1 });
    assert.equal(r.reply, 'Draft 2');
    assert.ok(JSON.stringify(r.calls.find(call => call.kind === 'review').request.messages).includes(RISKY));
  });

  await t.test('an ordinary task makes no extra request and reads as before', async () => {
    const r = await run({ goal: ORDINARY, script: () => 'Short waves scatter more.' });
    assert.deepEqual(r.counts, { lead: 1 });
    assert.equal(r.reply, 'Short waves scatter more.'); assert.equal(r.row('review').length, 0);
  });

  await t.test('no word of the question makes an answer high-risk, and neither does an earlier matter', async () => {
    const earlier = [{ id: 'a', role: 'user', content: RISKY }, { id: 'b', role: 'assistant', content: 'Usually with written notice in the rental contract.' }];
    const open = await run({ goal: 'Until when is the pharmacy open?', script: () => 'Until eight.' });
    assert.deepEqual(open.counts, { lead: 1 });
    const thanks = await run({ goal: 'thanks', earlier, script: () => 'You are welcome.' });
    assert.deepEqual(thanks.counts, { lead: 1 }); assert.equal(thanks.reply, 'You are welcome.');
    const followUp = await run({ goal: 'And if I stopped paying?', earlier, script: kind => kind === 'lead' ? risky('You can be sued.') : PASS });
    assert.deepEqual(followUp.counts, { lead: 1, review: 1 }); assert.ok(!followUp.reply.includes('HIGH RISK'));
  });

  await t.test('possible immediate danger: the advice to get help is shown first, the review comes after it', async () => {
    const r = await run({ goal: RISKY, stream: true, script: kind => kind === 'lead' ? risky(`${URGENT_MARKER}\nMove to a safe place first.`) : JSON.stringify({ decision: 'pass', problems: [], urgent: true }) });
    assert.equal(r.deltas[0], urgentHelp, 'the first thing on screen');
    assert.ok(r.deltas.every(text => text.startsWith(urgentHelp) && !text.includes('URGENT')), 'it stays on top and the marker never shows');
    assert.ok(r.order.indexOf('notice') < r.order.indexOf('review') && r.notices.length === 1);
    assert.ok(r.reply.startsWith(urgentHelp)); assert.equal(r.reply.split(urgentHelp).length, 2); assert.match(r.reply, /Move to a safe place first/); assert.ok(!r.reply.includes(URGENT_MARKER));
  });

  await t.test('the advice survives a rewritten answer, and a channel that cannot send it early', async () => {
    const r = await run({ goal: RISKY, onUrgentNotice: async () => { throw new Error('offline'); }, script: (kind, n) => kind === 'lead' ? risky(`${n === 1 ? `${URGENT_MARKER}\n` : ''}Answer ${n}.`) : revise() });
    assert.ok(r.reply.startsWith(urgentHelp)); assert.match(r.reply, /Answer 2\./); assert.ok(!r.reply.includes('Answer 1.'));
  });

  await t.test('a danger only the reviewer noticed is still put above the answer', async () => {
    const r = await run({ goal: RISKY, script: kind => kind === 'lead' ? risky('A calm answer.') : JSON.stringify({ decision: 'pass', problems: [], urgent: true }) });
    assert.ok(r.reply.startsWith(urgentHelp)); assert.match(r.reply, /A calm answer/); assert.equal(r.notices.length, 1);
  });
});
