const routeOptions = (scope = 'step') => ({ scope, context: null, benefit: { kind: 'specialized_context', reason: 'Keep this bounded specialist assignment separate from the remaining lead work.' } });
import { removeTraceFixtureHome } from '../../testSupport/traceFixtureHome.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// 2026-11-10 agent audit, second pass. Each case below runs the real execution graph against a fixture
// model. One parent test owns the fixture home (see src/runtime/testIsolation.test.js).
await test('lead loop fixes through the graph stay inside their fixture home', async t => {
  const home = mkdtempSync(join(tmpdir(), 'melo-loop-fixes-'));
  const oldHome = process.env.MELO_HOME, oldCalling = process.env.MELO_FUNCTION_CALLING;
  process.env.MELO_HOME = home;
  t.after(async () => { await removeTraceFixtureHome(home); if (oldHome === undefined) delete process.env.MELO_HOME; else process.env.MELO_HOME = oldHome; if (oldCalling === undefined) delete process.env.MELO_FUNCTION_CALLING; else process.env.MELO_FUNCTION_CALLING = oldCalling; });
  const { runChatAgentExecutionGraph } = await import('./chatExecutionRunner.js');
  const { saveState } = await import('../../state/stateStore.js');
  const { bootstrapBuiltinTools, registerTool, unregisterTool } = await import('../../tools/registry.js'); bootstrapBuiltinTools();
  const { beginSupplements, addSupplement, endSupplements } = await import('./supplements.js');
  const checker = request => String(request.systemPrompt).startsWith("You are Melo's task completion checker");
  const selfContained = JSON.stringify({ decision: 'complete', evaluationValid: true, needsEvaluation: false, turnKind: 'answer', reasonType: 'self_contained', reason: 'Answered.', requirements: [{ text: 'explanation', kind: 'response', status: 'met', evidenceIds: [] }] });
  let reads = 0, onRead = () => {};
  const tool = 'loop_fixture_read';
  registerTool({ id: tool, name: tool, description: 'Read the local fixture catalog', effect: 'read', capability: null, requiresPermission: false, parametersSchema: { type: 'object', properties: { page: { type: 'number' } } }, run: async args => { reads++; onRead(args); return { ok: true, output: `Catalog page ${args?.page ?? 0}: Model A, price 100 AUD, region AU, available now.` }; } });
  t.after(() => unregisterTool(tool));
  async function turn(id, goal, protocol, reply, extra = {}) {
    assert.equal(process.env.MELO_HOME, home, 'this test still runs inside its fixture home');
    process.env.MELO_FUNCTION_CALLING = protocol;
    reads = 0;
    const requests = [], events = [];
    const chat = { id, title: 'fixture', mode: 'chat', projectId: null, agentId: 'main', messages: [...(extra.history || []), { id: 'u-' + id, role: 'user', content: goal }], sessionMemory: [] };
    onRead = args => extra.onRead?.(args, chat);
    const state = { projects: [], chats: [chat], tasks: [], approvals: [], artifacts: [], commandRuns: [], externalConnectors: [], agentProfiles: { main: { id: 'main', name: 'Fixture', model: 'opaque', tools: ['local-files'], skills: [], channels: {}, evaluationMode: 'quick', collaboration: { canDelegate: false } } }, projectAgentOverrides: {}, settings: { selectedProjectId: null, selectedChatId: chat.id, selectedAgentId: 'main', activeMode: 'chat', promptHistory: [] } };
    await saveState(state);
    beginSupplements(chat.id);
    try {
      const result = await runChatAgentExecutionGraph({ config: { replyLanguage: 'en', authMode: 'unset', apiKey: '', baseUrl: '', model: 'opaque', toolCalling: protocol }, state, chat, workspace: { rootPath: home, exists: true, entries: [], filePaths: [], fileCount: 0, commandTemplates: [], commandRuns: [] }, connectors: [], skills: [], latestUserMessage: goal, agentId: 'main', sseEmitter: (type, event) => events.push({ type, ...event }),
        _dependencies: { turnTimeoutMs: 20 * 60000, getEmbedding: async () => null, createReply: async request => {
          requests.push({ purpose: request.purpose, messages: JSON.stringify(request.messages), first: request.messages?.[0]?.content, system: String(request.systemPrompt || ''), check: checker(request) });
          return reply(request, requests.filter(row => row.purpose === 'loop').length, chat);
        } } });
      return { result, requests, events };
    } finally { endSupplements(chat.id); onRead = () => {}; }
  }
  const text = (name, args, id) => '<tool_call>' + JSON.stringify({ ...(id === undefined ? {} : { id }), name, arguments: args }) + '</tool_call>';
  const native = list => ({ protocol: 'chat-completions', text: '', message: { role: 'assistant', content: '', tool_calls: list.map(([name, args]) => ({ type: 'function', function: { name, arguments: JSON.stringify(args) } })) } });
  const say = value => ({ protocol: 'chat-completions', text: value, message: { role: 'assistant', content: value } });
  const verifiedRead = request => {
    const observations = JSON.parse(request.messages[0].content).observations;
    const evidenceIds = observations.filter(row => row.ok === true && row.executed === true && row.type === 'tool').map(row => row.id);
    assert.ok(evidenceIds.length, 'the fixture verdict must cite an executed read');
    return JSON.stringify({ decision: 'complete', reasonType: 'fulfilled', requirements: [{ text: 'catalog price and region', kind: 'external_fact', status: 'met', evidenceIds }] });
  };

  await t.test('a calendar lookup is only an intermediate fact when the user wanted the forecast', async () => {
    const log = [];
    const fixture = 'loop_event_lookup';
    registerTool({ id:fixture, name:fixture, description:'Offline agenda and forecast records', effect:'read',
      capability:null, requiresPermission:false, parametersSchema:{type:'object',properties:{record:{type:'string'}}},
      run: async ({record}) => {
        log.push(record);
        return {ok:true,output:record === 'calendar' ? '演唱会 12 月 19 日 19:30，艺术中心。' : '艺术中心 12 月 19 日晚小雨，18°C。'};
      } });
    try {
      const {result, requests} = await turn('concert-forecast', '我下周演唱会的时候天气怎么样？', 'legacy', (request, step) => {
        if (checker(request)) {
          const ready = log.includes('forecast');
          return JSON.stringify({ decision:ready ? 'complete' : 'partial', turnKind:'task', reasonType:ready ? 'fulfilled' : 'lookup_missing',
            requirements:[
              {text:'演出时间和地点',kind:'external_fact',status:'met',evidenceIds:['agenda']},
              {text:'演出时天气',kind:'external_fact',status:ready?'met':'missing',evidenceIds:ready?['weather']:[]},
            ] });
        }
        if (step === 1) return text(fixture,{record:'calendar'},'agenda');
        if (step === 2) return '演唱会 12 月 19 日在艺术中心。';
        if (step === 3) return text(fixture,{record:'forecast'},'weather');
        return '12 月 19 日晚艺术中心有小雨，18°C。';
      });
      assert.deepEqual(log,['calendar','forecast']);
      assert.equal(requests.filter(row=>row.check).length,2);
      assert.match(result.normalizedReply.content,/18°C/u);
      assert.equal(result.normalizedReply.completion.outcome,'completed');
    } finally { unregisterTool(fixture); }
  });

  await t.test('amendments narrow the actual execution context and the next prompt together', async () => {
    const { currentRequestContext } = await import('../../runtime/requestScope.js');
    const seen = [];
    const { requests } = await turn('disable-midway','Read the local fixture catalog and check the web.', 'legacy', (request,step,chat) => {
      if (checker(request)) return verifiedRead(request);
      if (step === 1) { addSupplement(chat.id, '不要联网。'); return text(tool,{page:1},'old'); }
      if (step === 2) { addSupplement(chat.id, '价格用澳元。'); return 'obsolete'; }
      if (step === 3) return text(tool,{page:2},'local');
      return 'Model A costs 100 AUD.';
    },{onRead:(args,chat)=>{
      const policy=currentRequestContext().requestToolPolicy;
      seen.push([args.page,policy.fetchForbidden,policy.searchForbidden]);
      addSupplement(chat.id,'不要再使用任何工具。');
    }});
    assert.deepEqual(seen,[[2,true,true]]);
    const prompts=requests.filter(row=>row.purpose==='loop').map(row=>[row.system, row.first].join('\n'));
    assert.equal(prompts.length,4);
    assert.doesNotMatch(prompts[2],/## Search Routing/u);
    assert.match(prompts[3],/explicitly prohibited tools/u);
    assert.doesNotMatch(prompts[3],/Enabled capabilities:|Handle tasks directly with authorized tools|loop_fixture_read/u);
  });

  await t.test('an isolated inline translation needs one request, a factual explanation still gets checked', async () => {
    for (const [id, goal, answer, expected] of [
      ['phrase', '请把 Good morning 翻译成中文。', '早上好。', ['loop']],
      ['explain', '用一句话解释递归。', '递归指函数直接或间接地调用自身。', ['loop', 'goal-check']],
    ]) {
      const { result, requests } = await turn(id, goal, 'legacy', request => checker(request) ? selfContained : answer);
      assert.deepEqual(requests.map(row => row.purpose), expected);
      assert.equal(result.normalizedReply.content, answer);
    }
  });

  await t.test('review sees each complete amendment without model-facing wrappers', async () => {
    const goal='Explain recursion briefly.';
    const additions=['A'.repeat(1990),'B'.repeat(4000)];
    const {requests,result}=await turn('long-amendments',goal,'legacy',(request,step,chat)=>{
      if (checker(request)) return selfContained;
      if (step===1) for(const part of additions) assert.ok(addSupplement(chat.id,part));
      return 'A recursive procedure calls itself.';
    });
    const review=requests.find(row=>row.check);
    assert.ok(review);
    assert.equal(JSON.parse(review.first).goal,[goal,...additions].join('\n'));
    assert.equal(result.normalizedReply.completion.outcome,'completed');
  });

  await t.test('long requests and replies reach the real graph checker with both tails intact', async () => {
    const question = 'Summarize '.padEnd(12000, 'x') + 'Q';
    const answer = 'Summary '.padEnd(24000, 'y') + 'A';
    const { result, requests } = await turn('long-full-check', question, 'legacy', request => checker(request) ? selfContained : answer);
    assert.deepEqual(requests.map(row => row.purpose), ['loop', 'goal-check']);
    const review = JSON.parse(requests[1].first);
    assert.equal(review.goal, question);
    assert.equal(review.candidate, answer);
    assert.equal(result.normalizedReply.content, answer);
  });

  await t.test('a work admission refusal spends only the delivery reserve, not another work request',async()=>{
    const {currentRequestContext}=await import('../../runtime/requestScope.js');
    for (const left of [0,1]) {
      const {result,requests,events}=await turn('local-reserve-'+left,'Read the local fixture catalog and tell me the price.','legacy',(request,step)=>{
        if (request.purpose==='limit-delivery') return 'Model A costs 100 AUD.';
        if (request.purpose==='limit-check') return verifiedRead(request);
        if (step===1) return text(tool,{page:1},'one-read');
        throw new Error('unexpected additional work request');
      },{onRead:()=>{
        const budget=currentRequestContext().budget;
        budget.used.inputTokens=budget.maxInputTokens-budget.delivery.inputTokens-left;
      }});
      assert.equal(reads,1);
      assert.deepEqual(requests.map(row=>row.purpose),['loop','limit-delivery','limit-check']);
      assert.ok(events.some(e=>e.id==='budget:exhausted'));
      assert.ok(!events.some(e=>e.id==='budget:api'));
      assert.match(result.normalizedReply.content,/100 AUD/);
    }
  });

  await t.test('API quota stops further paid checking while retaining delivered tool receipts',async()=>{
    const {result,requests}=await turn('api-budget','Read the local fixture catalog and tell me the price.','native',(request,step)=>{
      if(step===1)return native([[tool,{page:1}]]);
      throw Object.assign(new Error('Connection budget reached; adjust its budget to continue.'),{code:'BUDGET_EXCEEDED'});
    });
    assert.equal(reads,1);assert.equal(requests.length,2,'no paid verification or delivery request after refusal');
    assert.match(result.normalizedReply.content,/budget reached/);
    assert.notEqual(result.normalizedReply.completion?.status,'completed');
    assert.ok(result.normalizedReply.toolResults?.length || result.toolResults?.length,'tool receipts remain available');
  });

  await t.test('unverifiable account usage cannot spend the delivery reserve', async () => {
    const { result, requests } = await turn('api-budget-unknown', 'Read the local fixture catalog.', 'legacy', () => {
      throw Object.assign(new Error('Connection budget unknown.'), { code: 'BUDGET_UNKNOWN' });
    });
    assert.deepEqual(requests.map(row => row.purpose), ['loop']);
    assert.match(result.normalizedReply.content, /budget unknown/);
    assert.notEqual(result.normalizedReply.completion?.outcome, 'completed');
  });

  await t.test('API quota reached during verification withholds the pending claim and makes no paid fallback request', async () => {
    const { result, requests } = await turn('api-budget-check', 'Read the local fixture catalog and tell me the price.', 'legacy', (request, step) => {
      if (checker(request)) throw Object.assign(new Error('Connection budget reached; adjust its budget to continue.'), { code: 'BUDGET_EXCEEDED' });
      if (step === 1) return text(tool, { page: 1 }, 'quota-read');
      return 'UNVERIFIED-PRICE: Model A costs 999 AUD.';
    });
    assert.equal(reads, 1);
    assert.deepEqual(requests.map(row => row.purpose), ['loop', 'loop', 'goal-check'], 'no paid delivery or recheck follows the budget refusal');
    assert.match(result.normalizedReply.content, /budget reached/);
    assert.doesNotMatch(result.normalizedReply.content, /UNVERIFIED-PRICE|999 AUD|Catalog page/);
    assert.notEqual(result.normalizedReply.completion.outcome, 'completed');
    assert.ok(result.normalizedReply.toolResults.some(row => row.toolCallId === 'quota-read' && row.ok));
  });

  await t.test('a server that sends no call ids keeps working when the turn changes its session', async () => {
    // The second request runs on the session built once routing closed (a supplement arrived). Its first
    // synthesized id used to be call_1 again, and the turn ended on DUPLICATE_CALL_ID.
    const { result, requests } = await turn('ids-native', 'Read the local fixture catalog and tell me the price of Model A.', 'native', (request, step, chat) => {
      if (checker(request)) return verifiedRead(request);
      if (step === 1) return native([[tool, { page: 1 }]]);
      if (step === 2) return native([[tool, { page: 2 }]]);
      return say('Model A costs 100 AUD and is sold in AU.');
    }, { onRead: (args, chat) => { if (args.page === 1) addSupplement(chat.id, 'Also say which region it is sold in.'); } });
    assert.equal(reads, 2, 'both reads ran');
    assert.match(result.normalizedReply.content, /100 AUD/);
    assert.equal(requests.filter(row => row.purpose === 'loop').length, 3);
  });

  await t.test('on the text protocol a repeated or numeric call id written by the model does not end the turn', async () => {
    const { result } = await turn('ids-text', 'Read the local fixture catalog and tell me the price of Model A.', 'legacy', (request, step) => {
      if (checker(request)) return verifiedRead(request);
      if (step === 1) return text(tool, { page: 1 }, 'call_1');
      if (step === 2) return text(tool, { page: 2 }, 'call_1');
      if (step === 3) return text(tool, { page: 3 }, 7);
      return 'Model A costs 100 AUD.';
    });
    assert.equal(reads, 3, 'every call ran once');
    assert.match(result.normalizedReply.content, /100 AUD/);
  });

  await t.test('after a supplement the ledger can still be revised, so the check it triggers can be satisfied', async () => {
    const quote = 'Catalog page 1: Model A, price 100 AUD, region AU, available now.';
    const items = ['A', 'B', 'C'].map(name => ({ fields: Object.fromEntries(Object.entries({ name: 'Model ' + name, model: 'Model ' + name, price: 100, currency: 'AUD', region: 'AU', availability: 'available' }).map(([key, value]) => [key, { value, evidence: [{ id: 'catalog-read', quote }] }])), match: 35, diversity: 8, reason: 'In the catalog.', conflicts: [], tags: [] }));
    const contract = JSON.stringify({ category: 'products' });
    const { result, requests } = await turn('ledger-supplement', 'Find products from the local catalog with verified prices and availability.', 'legacy', (request, step, chat) => {
      if (checker(request)) return JSON.stringify({ decision: 'complete', evaluationValid: true, needsEvaluation: false, reason: 'Checked.', requirements: [{ text: 'products', kind: 'external_fact', status: 'met', evidenceIds: ['catalog-read'] }] });
      if (step === 1) return text('task_progress', { action: 'contract', data: contract }, 'contract-1');
      if (step === 2) return text(tool, { page: 1 }, 'catalog-read');
      if (step === 3) return text('task_progress', { action: 'contract', data: contract }, 'contract-2');
      if (step === 4) return text('task_progress', { action: 'batch', data: JSON.stringify({ items, gaps: [] }) }, 'batch-1');
      return 'Found Model A, Model B and Model C at 100 AUD each, all available.';
    }, { onRead: (_args, chat) => addSupplement(chat.id, 'Prices must be in AUD.') });
    const sent = requests.filter(row => row.purpose === 'loop').map(row => row.messages).join('\n');
    assert.doesNotMatch(sent, /task_progress must be called alone by the lead with routing available|task_progress is not available/, 'the revised ledger calls were answered');
    assert.equal(result.normalizedReply.completion.task.evaluation.stale, false, 'the ledger was revised for the amended goal');
    assert.equal(result.normalizedReply.completion.outcome, 'completed');
  });

  await t.test('an answer that is written when the allowance ends is delivered, not rewritten', async () => {
    const answer = 'The sky is blue because air scatters short blue wavelengths of sunlight more than long red ones.';
    const { result, requests } = await turn('limit-pending', 'Explain in one sentence why the sky is blue.', 'legacy', request => {
      if (request.purpose === 'limit-check') return selfContained;
      if (request.purpose === 'limit-delivery') return 'Confirmed results: none.\n\nMissing: everything.\n\nNext steps: ask again.';
      // The provider reports a usage that leaves nothing for further work, only the delivery reserve.
      request.onProviderResponse?.({ usage: { input_tokens: 380000 } });
      return answer;
    });
    assert.deepEqual(requests.map(row => row.purpose), ['loop', 'limit-check'], 'no request asked the model to write the answer again');
    assert.equal(result.normalizedReply.content, answer);
    assert.equal(result.normalizedReply.completion.outcome, 'completed');
    assert.equal(result.normalizedReply.completion.reason, 'LIMIT_DELIVERED');
  });

  await t.test('when its check cannot run either, the written answer is withheld and marked unverified', async () => {
    const answer = 'The sky is blue because air scatters short blue wavelengths of sunlight more than long red ones.';
    const { result, requests } = await turn('limit-unchecked', 'Explain in one sentence why the sky is blue.', 'legacy', request => {
      if (request.purpose === 'limit-check') throw new Error('fixture: the check request failed');
      request.onProviderResponse?.({ usage: { input_tokens: 380000 } });
      return answer;
    });
    assert.deepEqual(requests.map(row => row.purpose), ['loop', 'limit-check']);
    assert.doesNotMatch(result.normalizedReply.content, /air scatters short blue/);
    assert.match(result.normalizedReply.content, /could not be checked/i);
    assert.equal(result.normalizedReply.completion.outcome, 'unverified');
    // The marker the answer carries on its last line is internal. With a note appended after it, it was no
    // longer at the end of the reply, where the finalize step looks for it, and stayed visible. (What becomes
    // of the claim it flags is the last case in this file.)
    const marked = await turn('limit-marker', 'Explain in one sentence why the sky is blue.', 'legacy', request => {
      if (request.purpose === 'limit-check') throw new Error('fixture: the check request failed');
      request.onProviderResponse?.({ usage: { input_tokens: 380000 } });
      return answer + '\n[UNCERTAIN: air scatters blue light more than red]';
    });
    assert.doesNotMatch(marked.result.normalizedReply.content, /air scatters short blue/);
    assert.doesNotMatch(marked.result.normalizedReply.content, /UNCERTAIN/);
    assert.match(marked.result.normalizedReply.content, /could not be checked/i);
  });

  await t.test('a supplement that arrives while an answer waits for its check sends the turn back to work', async () => {
    // The stale answer used to be checked against the amended goal; a pass closed the turn and the
    // supplement was recorded as used although no answer had seen it.
    const { result, requests } = await turn('supplement-pending', 'Read the local fixture catalog and tell me the price of Model A.', 'legacy', (request, step, chat) => {
      if (checker(request)) return JSON.stringify({ decision: 'complete', evaluationValid: true, needsEvaluation: false, reason: 'Read.', requirements: [{ text: 'price', kind: 'external_fact', status: 'met', evidenceIds: ['read-1'] }] });
      if (step === 1) return text(tool, { page: 1 }, 'read-1');
      if (step === 2) { addSupplement(chat.id, 'Also name the region.'); return 'STALE: Model A costs 100 AUD.'; }
      return 'Model A costs 100 AUD and is sold in AU.';
    });
    const checks = requests.filter(row => row.check);
    assert.equal(checks.length, 1, 'only the answer written after the supplement is checked');
    assert.doesNotMatch(checks[0].messages, /STALE/);
    assert.match(requests.filter(row => row.purpose === 'loop')[2].messages, /Also name the region/, 'the next work request carries the supplement');
    assert.match(result.normalizedReply.content, /sold in AU/);
  });

  await t.test('a successful check superseded by new user requirements cannot accept the old answer', async () => {
    let reviews = 0;
    const { result, requests, events } = await turn('supplement-during-check', 'Read the local catalog and tell me the price of Model A.', 'legacy', (request, step, chat) => {
      if (checker(request)) {
        const snapshot = JSON.parse(request.messages[0].content);
        if (++reviews === 1) {
          assert.match(snapshot.candidate, /OLD-PRICE-ONLY/);
          addSupplement(chat.id, 'Also include the region where Model A is sold.');
        } else {
          assert.match(JSON.stringify(snapshot), /Also include the region/);
          assert.match(snapshot.candidate, /sold in AU/);
          assert.doesNotMatch(snapshot.candidate, /OLD-PRICE-ONLY/);
        }
        return JSON.stringify({ decision: 'complete', reasonType: 'fulfilled', requirements: [
          { text: reviews === 1 ? 'price' : 'price and region', kind: 'external_fact', status: 'met', evidenceIds: ['original-read'] },
        ] });
      }
      if (step === 1) return text(tool, { page: 1 }, 'original-read');
      if (step === 2) return 'OLD-PRICE-ONLY: Model A costs 100 AUD.';
      assert.match(JSON.stringify(request.messages), /Also include the region/);
      return 'Model A costs 100 AUD and is sold in AU.';
    });
    assert.equal(reads, 1, 'the original successful read is reused');
    assert.equal(reviews, 2, 'the superseded success cannot replace the new goal check');
    assert.deepEqual(requests.map(row => row.purpose), ['loop', 'loop', 'goal-check', 'loop', 'goal-check']);
    assert.equal(result.normalizedReply.content, 'Model A costs 100 AUD and is sold in AU.');
    assert.equal(result.normalizedReply.completion.outcome, 'completed');
    const reviewEvents = events.filter(event => /^goal-check:/.test(event.id || ''));
    assert.equal(reviewEvents.filter(event => event.status === 'completed').length, 1, 'only the revised answer was accepted');
    assert.ok(reviewEvents.some(event => event.status === 'failed' && /superseded check/.test(event.output || '')));
  });

  await t.test('the check\'s feedback stays part of the same turn and the check sees the conversation, not tool traffic', async () => {
    const history = [{ id: 'h1', role: 'user', content: 'EARLIER-QUESTION: which models are in the local catalog?' }, { id: 'h2', role: 'assistant', content: 'EARLIER-ANSWER: Model A and Model B.' }];
    let verdicts = 0;
    const { requests } = await turn('feedback-context', 'And what does the first one cost?', 'legacy', (request, step) => {
      if (checker(request)) return ++verdicts === 1
        ? JSON.stringify({ decision: 'continue', evaluationValid: true, needsEvaluation: false, reasonType: 'lookup_missing', reason: 'Not read yet.', nextStep: 'Read page 6.', requirements: [{ text: 'price', kind: 'external_fact', status: 'missing', evidenceIds: [] }] })
        : JSON.stringify({ decision: 'partial', evaluationValid: true, needsEvaluation: false, reasonType: 'unavailable', reason: 'fixture', requirements: [{ text: 'price', kind: 'external_fact', status: 'unavailable', evidenceIds: [] }] });
      if (step <= 5) return text(tool, { page: step }, 'read-' + step);
      if (step === 6) return 'Model A costs 100 AUD.';
      if (step === 7) return text(tool, { page: 6 }, 'read-6');
      return 'Model A costs 100 AUD (page 6).';
    }, { history });
    const loops = requests.filter(row => row.purpose === 'loop'), checks = requests.filter(row => row.check);
    // After five tool rounds the last eight loop messages are calls and results; the check still gets the conversation.
    const context = JSON.parse(JSON.parse(checks[0].messages)[0].content).context.messages.map(row => row.content).join('\n');
    assert.match(context, /EARLIER-QUESTION/); assert.match(context, /EARLIER-ANSWER/); assert.match(context, /And what does the first one cost/);
    assert.doesNotMatch(context, /Catalog page|tool_call|tool_result/, 'no tool traffic is passed off as conversation');
    assert.doesNotMatch(JSON.stringify(JSON.parse(JSON.parse(checks[1].messages)[0].content).context.messages), /The task is not finished/, 'nor the host\'s own feedback');
    // The request after the feedback keeps the turn context where it was: the prefix up to the feedback is unchanged.
    const before = JSON.parse(loops[5].messages), after = JSON.parse(loops[6].messages);
    assert.equal(after.length > before.length, true);
    assert.deepEqual(after.slice(0, before.length), before, 'everything sent before the feedback is byte-for-byte the same');
    assert.match(after.at(-1).content, /The task is not finished/);
  });

  await t.test('a continued assignment is told what its earlier run found', async () => {
    const member = request => /You are the internal/.test(request.system || String(request.systemPrompt || ''));
    const seen = [];
    let lead = 0;
    await turn('resume-member', 'Read my local notes about the fixture catalog and tell me the price of Model A.', 'legacy', (request, step) => {
      if (checker(request)) return JSON.stringify({ decision: 'partial', evaluationValid: true, needsEvaluation: false, reasonType: 'unavailable', reason: 'fixture', requirements: [{ text: 'price', kind: 'external_fact', status: 'unavailable', evidenceIds: [] }] });
      if (member(request)) { seen.push(JSON.stringify(request.messages)); return seen.length === 1 ? 'FIRST-RUN-FINDING: the notes list Model A at 100 AUD; the region is still unknown.' : 'The region is AU.'; }
      lead++;
      if (lead === 1) return text('route_task', { ...routeOptions(), role: 'lookup', task: 'Read the notes and report the price of Model A.' }, 'route-1');
      if (lead === 2) return text('route_task', { ...routeOptions(), role: 'lookup', task: 'Now report the region of Model A.', resume: 'route-1' }, 'route-2');
      return 'Model A costs 100 AUD in AU.';
    });
    assert.equal(seen.length, 2, 'both member runs started');
    assert.doesNotMatch(seen[0], /Your earlier run on this assignment/);
    assert.match(seen[1], /Your earlier run on this assignment ended with this handoff/);
    assert.match(seen[1], /FIRST-RUN-FINDING/, 'the continuation sees what the first run reported');
  });

  await t.test('assignments that are refused again and again close routing instead of spending the allowance', async () => {
    const invalid = text('route_task', { role: 'no-such-role', task: 'Look it up.' });
    const { result, requests } = await turn('refused-routes', 'Read my local notes about the fixture catalog and tell me the price of Model A.', 'legacy', request => {
      if (checker(request)) return JSON.stringify({ decision: 'partial', evaluationValid: true, needsEvaluation: false, reasonType: 'unavailable', reason: 'fixture', requirements: [{ text: 'price', kind: 'external_fact', status: 'unavailable', evidenceIds: [] }] });
      return /Internal assignments are closed for this turn/.test(JSON.stringify(request.messages)) ? 'I could not assign this; the notes were not read.' : invalid;
    });
    const loops = requests.filter(row => row.purpose === 'loop');
    assert.equal(loops.length <= 5, true, `the refusals are bounded: ${loops.length} requests`);
    assert.match(result.normalizedReply.content, /incomplete/i);
    assert.notEqual(result.normalizedReply.completion.outcome, 'completed');
  });

  await t.test('what a member\'s tools did is kept with the saved reply', async () => {
    const member = request => /You are the internal/.test(String(request.systemPrompt || ''));
    let lead = 0, memberStep = 0;
    const { result } = await turn('member-record', 'Read my local notes about the fixture catalog and tell me the price of Model A.', 'legacy', request => {
      if (checker(request)) return JSON.stringify({ decision: 'partial', evaluationValid: true, needsEvaluation: false, reasonType: 'unavailable', reason: 'fixture', requirements: [{ text: 'price', kind: 'external_fact', status: 'unavailable', evidenceIds: [] }] });
      if (member(request)) return ++memberStep === 1 ? text('file_read', { path: 'notes.txt' }, 'member-read') : 'The notes could not be read.';
      return ++lead === 1 ? text('route_task', { ...routeOptions(), role: 'lookup', task: 'Read notes.txt and report the price of Model A.' }, 'route-1') : 'The notes could not be read.';
    });
    const kept = result.normalizedReply.toolResults || [];
    const row = kept.find(entry => entry.toolCallId === 'job-1:member-read');
    assert.ok(row, 'the member\'s call is in the saved record: ' + JSON.stringify(kept.map(entry => entry.toolCallId)));
    assert.equal(row.toolName, 'file_read');
  });

  await t.test('an answer the check sent back is not published as the fallback when the allowance then ends', async () => {
    const rejected = 'REJECTED-DRAFT: Model A costs 999 AUD.';
    const { result, requests } = await turn('limit-rejected', 'Read the local fixture catalog and tell me the price of Model A.', 'legacy', (request, step) => {
      if (request.purpose === 'goal-check') return JSON.stringify({ decision: 'continue', evaluationValid: true, needsEvaluation: false, reasonType: 'lookup_missing', reason: 'The price was not read.', nextStep: 'Read the catalog.', requirements: [{ text: 'price', kind: 'external_fact', status: 'missing', evidenceIds: [] }] });
      if (request.purpose === 'limit-delivery') throw new Error('fixture: the delivery request failed');
      if (step === 1) return rejected;
      if (step === 2) return text(tool, { page: 1 }, 'read-1');
      // The allowance for work ends here (the delivery reserve remains): this call is refused and no new answer is ever written.
      request.onProviderResponse?.({ usage: { input_tokens: 340000 } });
      return text(tool, { page: 2 }, 'read-2');
    });
    assert.ok(requests.some(row => row.purpose === 'limit-delivery'), 'without a pending answer the delivery is written from the evidence');
    assert.doesNotMatch(result.normalizedReply.content, /REJECTED-DRAFT/, 'the answer the check rejected is not delivered as if it stood');
    assert.doesNotMatch(result.normalizedReply.content, /Catalog page 1/, 'raw private tool output is not a user-ready fallback');
    assert.ok(result.normalizedReply.toolResults.some(row => row.toolCallId === 'read-1'), 'the execution receipt is still saved');
  });

  // 2026-11-10 pre-push review. The written answer that is delivered at a limit is checked like any answer,
  // and that check also judges the claim the answer flagged as uncertain. The limit path removed the marker
  // before the last step saw it and skipped that step's verification: a claim the check had just corrected
  // reached the user uncorrected, in a reply recorded as complete.
  await t.test('a written answer delivered at a limit keeps the verdict on the claim it flagged', async () => {
    const goal = 'Read the local fixture catalog and tell me the price of Model A.';
    const answered = 'Model A costs 999 AUD.\n[UNCERTAIN: the price of Model A]';
    const check = claim => JSON.stringify({ decision: 'complete', evaluationValid: true, needsEvaluation: false, turnKind: 'task', reasonType: 'fulfilled', reason: 'checked', nextStep: '',
      requirements: [{ text: 'price', kind: 'external_fact', status: 'met', evidenceIds: ['read-1'] }], ...(claim ? { claim } : {}) });
    const asked = [];
    const run = (id, limitCheck, candidate = answered) => turn(id, goal, 'legacy', (request, step) => {
      if (request.purpose === 'limit-check') { asked.push(JSON.parse(request.messages[0].content).uncertainClaim); return limitCheck(); }
      if (request.purpose === 'limit-delivery') return 'Confirmed results: rewritten.';
      if (String(request.systemPrompt).startsWith('Review factual claims')) throw new Error('fixture: an answer delivered at a limit makes no verification request of its own');
      if (step === 1) return text(tool, { page: 1 }, 'read-1');
      // Writing the answer uses up the allowance for work; only the delivery reserve is left for its check.
      request.onProviderResponse?.({ usage: { input_tokens: 370000 } });
      return candidate;
    });
    const corrected = await run('limit-claim-corrected', () => check({ verdict: 'CORRECTED', evidenceId: 'read-1', evidenceQuote: 'price 100 AUD', originalClaim: 'Model A costs 999 AUD.', correction: 'Model A costs 100 AUD.' }));
    assert.deepEqual(corrected.requests.map(row => row.purpose), ['loop', 'loop', 'limit-check'], 'the answer is not rewritten and nothing else is asked');
    assert.deepEqual(asked, ['the price of Model A'], 'the delivery check is asked about the flagged claim');
    assert.equal(corrected.result.normalizedReply.content, 'Model A costs 100 AUD.', 'the correction is applied and the marker is gone');
    assert.deepEqual(corrected.result.verificationRecord, { verdict: 'CORRECTED', claim: 'the price of Model A', correction: 'Model A costs 100 AUD.' });
    assert.ok(corrected.events.some(event => event.id === 'claim:verdict' && event.outputMessageId === 'output.claimCorrected'), 'the run record says what became of the claim');
    assert.equal(corrected.result.normalizedReply.completion.reason, 'LIMIT_DELIVERED');
    // A claim the check found no support for is withheld, as on the ordinary path.
    const unsupported = await run('limit-claim-unsupported', () => check({ verdict: 'UNVERIFIED' }));
    assert.doesNotMatch(unsupported.result.normalizedReply.content, /999 AUD/);
    assert.notEqual(unsupported.result.normalizedReply.completion.outcome, 'completed');
    assert.ok(unsupported.events.some(event => event.id === 'claim:verdict' && event.outputMessageId === 'output.claimUnverified'));
    // So is a claim nothing judged because the check could not run; what the delivery adds comes after it.
    const unchecked = await run('limit-claim-unchecked', () => { throw new Error('fixture: the check request failed'); });
    assert.doesNotMatch(unchecked.result.normalizedReply.content, /999 AUD/);
    assert.match(unchecked.result.normalizedReply.content, /could not be checked/);
    assert.doesNotMatch(unchecked.result.normalizedReply.content, /UNCERTAIN/);
    assert.equal(unchecked.result.normalizedReply.completion.outcome, 'unverified');
    // A claim the check verified leaves the answer exactly as written.
    const verified = await run('limit-claim-verified', () => check({ verdict: 'VERIFIED', evidenceId: 'read-1', evidenceQuote: 'price 100 AUD' }), 'Model A costs 100 AUD.\n[UNCERTAIN: the price of Model A]');
    assert.equal(verified.result.normalizedReply.content, 'Model A costs 100 AUD.');
    assert.equal(verified.result.verificationRecord, null);
  });
});
