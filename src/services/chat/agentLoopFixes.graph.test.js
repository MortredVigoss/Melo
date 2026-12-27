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
  const { beginSupplements, addSupplement, endSupplements, readSupplements } = await import('./supplements.js');
  const { limitsReader } = await import('../../testSupport/messageReading.js');
  const reviewer = request => request.purpose === 'independent-review';
  const PASS = JSON.stringify({ decision: 'pass', problems: [] });
  // Such an answer is read by a second Agent before it is delivered.
  const RISKY = 'What does the law say about ending a rental contract early?', risky = value => value + '\n[HIGH RISK: legal position]';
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
    if (extra.readRisk) readSupplements(chat.id, {}, async text => ({ text, ok: true, modes: { intent: 'model' }, value: { risk: 'high' } }));
    if (extra.limits) readSupplements(chat.id, {}, limitsReader(extra.limits));
    try {
      const result = await runChatAgentExecutionGraph({ config: { replyLanguage: 'en', authMode: 'unset', apiKey: '', baseUrl: '', model: 'opaque', toolCalling: protocol }, state, chat, workspace: { rootPath: home, exists: true, entries: [], filePaths: [], fileCount: 0, commandTemplates: [], commandRuns: [] }, connectors: [], skills: [], latestUserMessage: goal, agentId: 'main', sseEmitter: (type, event) => events.push({ type, ...event }),
        _dependencies: { turnTimeoutMs: 20 * 60000, getEmbedding: async () => null, createReply: async request => {
          requests.push({ purpose: request.purpose, messages: JSON.stringify(request.messages), first: request.messages?.[0]?.content, system: String(request.systemPrompt || '') });
          return reply(request, requests.filter(row => row.purpose === 'loop').length, chat);
        } } });
      return { result, requests, events };
    } finally { endSupplements(chat.id); onRead = () => {}; }
  }
  const text = (name, args, id) => '<tool_call>' + JSON.stringify({ ...(id === undefined ? {} : { id }), name, arguments: args }) + '</tool_call>';
  const native = list => ({ protocol: 'chat-completions', text: '', message: { role: 'assistant', content: '', tool_calls: list.map(([name, args]) => ({ type: 'function', function: { name, arguments: JSON.stringify(args) } })) } });
  const say = value => ({ protocol: 'chat-completions', text: value, message: { role: 'assistant', content: value } });
  const ask = ['ask_user', { question: 'Which plan?', plans: false, options: [{ label: 'A' }, { label: 'B' }] }];
  for (const protocol of ['legacy', 'native']) {
    const batch = (calls, prose = '') => {
      if (protocol === 'legacy') return [prose, ...calls.map(call => text(...call))].filter(Boolean).join('\n');
      const chosen = native(calls);
      return { ...chosen, text: prose, message: { ...chosen.message, content: prose } };
    };
    await t.test(protocol + ' a plain question needs no review and publishes only its prose and choices', async () => {
      const { result, requests, events } = await turn('plain-question-' + protocol, 'Select a day.', protocol, () => batch([ask]));
      assert.deepEqual(requests.map(row => row.purpose), ['loop']);
      assert.equal(result.normalizedReply.content, 'Which plan?');
      assert.equal(result.normalizedReply.choices.kind, 'question');
      assert.equal(events.filter(row => row.id === 'ask:user').length, 1);
      assert.equal(reads, 0);
    });
    await t.test(protocol + ' holds the whole batch until the question is offered alone', async () => {
      const read = [tool, { page: 3 }];
      for (const [index, calls] of [[ask, read], [read, ask]].entries()) {
        const { result, requests, events } = await turn('mixed-' + protocol + index, 'Choose a plan.', protocol,
          (_, n) => n === 1 ? batch(calls) : batch([ask]));
        assert.equal(reads, 0);
        assert.equal(requests.length, 2);
        assert.match(requests[1].messages, /ask_user/);
        assert.ok(!events.some(row => row.type === 'tool_calls_start' || row.type === 'tool_permission'));
        assert.deepEqual(events.filter(row => row.type === 'image_task_resolved').map(row => row.action), ['none']);
        assert.equal(events.filter(row => row.id === 'ask:user').length, 1);
        assert.equal(result.normalizedReply.content, 'Which plan?');
        assert.equal(result.normalizedReply.choices.kind, 'question');
      }
    });
    await t.test(protocol + ' a mixed batch cannot trigger routing or implicit repair before a choice', async () => {
      const member = ['route_task', { ...routeOptions(), role: 'lookup', task: 'Read the local catalog.' }];
      const picture = ['image', { action: 'generate', prompt: 'deferred' }];
      const { result, requests, events } = await turn('hold-' + protocol, 'Choose a plan.', protocol,
        (_, n) => n === 1 ? batch([member, picture, ask]) : batch([ask]));
      assert.deepEqual(requests.map(row => row.purpose), ['loop','loop']);
      assert.ok(!events.some(row => row.type === 'tool_permission' || row.type === 'tool_calls_start' || row.role === 'lookup'));
      assert.deepEqual(events.filter(row => row.type === 'image_task_resolved').map(row => row.action), ['none']);
      assert.equal(result.normalizedReply.completion.outcome, 'needs_user');
    });
    await t.test(protocol + ' an unresolved objection follows the proposal through ask_user', async () => {
      let examined = 0;
      const { result } = await turn('object-' + protocol, RISKY, protocol, (request, n) => {
        if (reviewer(request)) return ++examined === 1
          ? JSON.stringify({ decision: 'revise', problems: [{ problem: 'Keep the original concern' }] })
          : '{"open":[1]}';
        if (n === 1) return protocol === 'legacy' ? risky('Plan A.') : say(risky('Plan A.'));
        return batch([ask], 'Plan A.');
      });
      assert.equal(examined, 2);
      assert.match(result.normalizedReply.content, /Keep the original concern/);
      assert.doesNotMatch(result.normalizedReply.content, /tool_call|HIGH RISK/);
      assert.equal(result.normalizedReply.choices.kind, 'question');
      assert.equal(result.normalizedReply.completion.outcome, 'needs_user');
    });
  }
  await t.test('a proposal on an amended high-risk turn is reviewed before publishing its options', async () => {
    const { result, requests, events } = await turn('amended-question', 'Compare options', 'legacy', (request, step, chat) => {
      if (reviewer(request)) return PASS;
      if (step === 1) { assert.ok(addSupplement(chat.id, RISKY)); return 'Superseded'; }
      return 'Plan A. Plan B.\n' + text(...ask);
    }, { readRisk: true });
    assert.deepEqual(requests.map(r => r.purpose), ['loop','loop','independent-review']);
    assert.match(requests.at(-1).messages,/Plan A/);
    assert.doesNotMatch(requests.at(-1).messages,/tool_call/);
    assert.equal(result.normalizedReply.completion.outcome, 'needs_user');
    assert.equal(result.normalizedReply.work.risk.highRisk, true);
    const reviewed = events.findIndex(row => row.role === 'review' && row.status === 'completed');
    assert.ok(reviewed >= 0 && events.findIndex(row => row.id === 'ask:user') > reviewed);
  });

  await t.test('a reviewer sent a proposal back and the new plain reply drops the earlier options', async () => {
    let reviews = 0;
    const { result, events } = await turn('correct-question', RISKY, 'legacy', (request, step) => {
      if (reviewer(request)) return ++reviews === 1
        ? JSON.stringify({ decision: 'revise', problems: [{ problem: 'Check that again' }] }) : '{"open":[]}';
      return step === 1 ? risky('Plan A.') + '\n' + text(...ask) : 'I have verified it.';
    });
    assert.equal(reviews, 2);
    assert.equal(result.normalizedReply.completion.outcome, 'completed');
    assert.equal(result.normalizedReply.content, 'I have verified it.');
    assert.equal(result.normalizedReply.choices, null);
    assert.equal(events.filter(row => row.id === 'ask:user').length, 0);
  });

  await t.test('a step handoff with risk requires review of the final answer without a second marker', async () => {
    let lead = 0, reviews = 0, members = 0;
    const { result } = await turn('member-risk', RISKY, 'legacy', request => {
      if (reviewer(request)) { reviews++; return PASS; }
      if (/You are the internal/.test(request.systemPrompt || '')) { members++; return risky('Check the conditions.'); }
      if (++lead === 1) return text('route_task', { ...routeOptions(), role: 'lookup', task: 'Compare alternatives.' }, 'route-step');
      return 'Read the conditions before deciding.';
    });
    assert.deepEqual([members, reviews], [1, 1]);
    assert.equal(result.normalizedReply.completion.reason, 'INDEPENDENT_REVIEW_PASSED');
  });

  await t.test('an answer that names what is still open is sent on once, and the lookup then settles it', async () => {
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
        if (step === 1) return text(fixture,{record:'calendar'},'agenda');
        if (step === 2) return '演唱会 12 月 19 日在艺术中心。\n[UNCERTAIN: 演出时的天气]';
        if (step === 3) assert.match(request.messages.at(-1).content,/演出时的天气/u);
        if (step === 3) return text(fixture,{record:'forecast'},'weather');
        return '12 月 19 日晚艺术中心有小雨，18°C。';
      });
      assert.deepEqual(log,['calendar','forecast']);
      assert.deepEqual(requests.map(row=>row.purpose),['loop','loop','loop','loop']);
      assert.equal(result.normalizedReply.content,'12 月 19 日晚艺术中心有小雨，18°C。');
      assert.equal(result.normalizedReply.completion.outcome,'completed');
    } finally { unregisterTool(fixture); }
  });

  await t.test('amendments narrow the actual execution context and the next prompt together', async () => {
    const { currentRequestContext } = await import('../../runtime/requestScope.js');
    const seen = [];
    const { requests } = await turn('disable-midway','Read the local fixture catalog and check the web.', 'legacy', (request,step,chat) => {
      if (step === 1) { addSupplement(chat.id, '不要联网。'); return text(tool,{page:1},'old'); }
      if (step === 2) { addSupplement(chat.id, '价格用澳元。'); return 'obsolete'; }
      if (step === 3) return text(tool,{page:2},'local');
      return 'Model A costs 100 AUD.';
    },{limits:{'不要联网。':['noNetwork'],'不要再使用任何工具。':['noTools']},onRead:(args,chat)=>{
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

  await t.test('a translation and an explanation need one request each', async () => {
    for (const [id, goal, answer] of [
      ['phrase', '请把 Good morning 翻译成中文。', '早上好。'],
      ['explain', '用一句话解释递归。', '递归指函数直接或间接地调用自身。'],
    ]) {
      const { result, requests } = await turn(id, goal, 'legacy', () => answer);
      assert.deepEqual(requests.map(row => row.purpose), ['loop']);
      assert.equal(result.normalizedReply.content, answer);
    }
  });

  await t.test('the reviewer reads the whole request with every amendment, the whole answer and the conversation, without wrappers or tool traffic', async () => {
    const goal = RISKY + ' ' + 'x'.repeat(9000) + 'Q', additions = ['A'.repeat(1990), 'B'.repeat(4000)], answer = 'Usually with written notice. '.padEnd(24000, 'y') + 'Z';
    const history = [{ id: 'h1', role: 'user', content: 'EARLIER-QUESTION: how long is my rental contract?' }, { id: 'h2', role: 'assistant', content: 'EARLIER-ANSWER: twelve months.' }];
    const { requests, result } = await turn('full-review', goal, 'legacy', (request, step, chat) => {
      if (reviewer(request)) return PASS;
      if (step === 1) for (const part of additions) assert.ok(addSupplement(chat.id, part));
      return step <= 3 ? text(tool, { page: step }, 'read-' + step) : risky(answer);
    }, { history });
    assert.deepEqual(requests.map(row => row.purpose).slice(-2), ['loop', 'independent-review']);
    const input = JSON.parse(JSON.parse(requests.at(-1).messages)[0].content.replace(/^[^{]*/, ''));
    assert.equal(input.request, [goal, ...additions].join('\n'));
    assert.equal(input.answer, answer);
    const conversation = input.conversation.map(row => row.content).join('\n');
    assert.match(conversation, /EARLIER-QUESTION[\s\S]*EARLIER-ANSWER[\s\S]*ending a rental contract/);
    assert.doesNotMatch(conversation, /Catalog page|tool_call|tool_result/, 'no tool traffic is passed off as conversation');
    assert.ok(input.evidence.some(row => /Catalog page/.test(row.text)), 'what was read is there as evidence');
    assert.equal(result.normalizedReply.content, answer);
    assert.equal(result.normalizedReply.completion.outcome, 'completed');
  });

  await t.test('a work admission refusal spends only the delivery reserve, not another work request',async()=>{
    const {currentRequestContext}=await import('../../runtime/requestScope.js');
    for (const left of [0,1]) {
      const {result,requests,events}=await turn('local-reserve-'+left,'Read the local fixture catalog and tell me the price.','legacy',(request,step)=>{
        if (request.purpose==='limit-delivery') return 'Model A costs 100 AUD.';
        if (step===1) return text(tool,{page:1},'one-read');
        throw new Error('unexpected additional work request');
      },{onRead:()=>{
        const budget=currentRequestContext().budget;
        budget.used.inputTokens=budget.maxInputTokens-budget.delivery.inputTokens-left;
      }});
      assert.equal(reads,1);
      assert.deepEqual(requests.map(row=>row.purpose),['loop','limit-delivery']);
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

  await t.test('a request that fails after an answer was written does not take the answer away', async () => {
    const answer = 'Model A costs 100 AUD.', open = 'the delivery time';
    for (const [id, error, said] of [
      ['connection', new Error('fixture: the connection was lost'), 'completed'],
      ['quota', Object.assign(new Error('Connection budget reached; adjust its budget to continue.'), { code: 'BUDGET_EXCEEDED' }), 'budget_exhausted'],
    ]) {
      const { result, requests, events } = await turn('written-' + id, 'Read the local fixture catalog and tell me the price.', 'legacy', (_request, step) => {
        if (step === 1) return text(tool, { page: 1 }, 'price-read');
        if (step === 2) return `${answer}\n[UNCERTAIN: ${open}]`;
        throw error;
      });
      assert.deepEqual(requests.map(row => row.purpose), ['loop', 'loop', 'loop'], 'nothing more is asked after the failure');
      const { content, completion, toolResults } = result.normalizedReply;
      assert.ok(content.startsWith(answer) && content.includes(open), content);
      assert.equal(content.includes('budget reached'), id === 'quota');
      assert.equal(completion.outcome, said);
      assert.ok(toolResults.some(row => row.toolCallId === 'price-read' && row.ok));
      assert.ok(events.some(event => event.id === (id === 'quota' ? 'budget:api' : 'core:stop') && event.status === 'failed'), 'the run record says why it ended');
    }
    await assert.rejects(turn('nothing-written', 'Read the local fixture catalog.', 'legacy', () => { throw new Error('fixture: the connection was lost'); }), /connection was lost/, 'without an answer the turn has failed');
  });

  await t.test('a server that sends no call ids keeps working when the turn changes its session', async () => {
    // The second request runs on the session built once routing closed (a supplement arrived). Its first
    // synthesized id used to be call_1 again, and the turn ended on DUPLICATE_CALL_ID.
    const { result, requests } = await turn('ids-native', 'Read the local fixture catalog and tell me the price of Model A.', 'native', (request, step, chat) => {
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
      if (step === 1) return text(tool, { page: 1 }, 'call_1');
      if (step === 2) return text(tool, { page: 2 }, 'call_1');
      if (step === 3) return text(tool, { page: 3 }, 7);
      return 'Model A costs 100 AUD.';
    });
    assert.equal(reads, 3, 'every call ran once');
    assert.match(result.normalizedReply.content, /100 AUD/);
  });

  await t.test('after a supplement the ledger can still be revised', async () => {
    const quote = 'Catalog page 1: Model A, price 100 AUD, region AU, available now.';
    const items = ['A', 'B', 'C'].map(name => ({ fields: Object.fromEntries(Object.entries({ name: 'Model ' + name, model: 'Model ' + name, price: 100, currency: 'AUD', region: 'AU', availability: 'available' }).map(([key, value]) => [key, { value, evidence: [{ id: 'catalog-read', quote }] }])), match: 35, diversity: 8, reason: 'In the catalog.', conflicts: [], tags: [] }));
    const contract = JSON.stringify({ category: 'products' });
    const { result, requests } = await turn('ledger-supplement', 'Find products from the local catalog with verified prices and availability.', 'legacy', (request, step, chat) => {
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

  await t.test('an answer written with the last of the allowance is delivered, not rewritten', async () => {
    const answer = 'The sky is blue because air scatters short blue wavelengths of sunlight more than long red ones.';
    const { result, requests } = await turn('limit-pending', 'Explain in one sentence why the sky is blue.', 'legacy', request => {
      if (request.purpose === 'limit-delivery') return 'Confirmed results: none.\n\nMissing: everything.\n\nNext steps: ask again.';
      // The provider reports a usage that leaves nothing for further work, only the delivery reserve.
      request.onProviderResponse?.({ usage: { input_tokens: 380000 } });
      return answer;
    });
    assert.deepEqual(requests.map(row => row.purpose), ['loop'], 'no request asked the model to write the answer again');
    assert.equal(result.normalizedReply.content, answer);
    assert.equal(result.normalizedReply.completion.outcome, 'completed');
    assert.equal(result.normalizedReply.completion.reason, 'ANSWER_DELIVERED');
  });

  await t.test('a supplement that arrives with an answer makes that answer an old one', async () => {
    const { result, requests } = await turn('supplement-pending', 'Read the local fixture catalog and tell me the price of Model A.', 'legacy', (_request, step, chat) => {
      if (step === 1) return text(tool, { page: 1 }, 'read-1');
      if (step === 2) { addSupplement(chat.id, 'Also name the region.'); return 'STALE: Model A costs 100 AUD.'; }
      return 'Model A costs 100 AUD and is sold in AU.';
    });
    assert.match(requests.filter(row => row.purpose === 'loop')[2].messages, /Also name the region/, 'the next work request carries the supplement');
    assert.equal(result.normalizedReply.content, 'Model A costs 100 AUD and is sold in AU.');
  });

  await t.test('a review that ends after the user changed the request does not deliver the old answer', async () => {
    let reviews = 0;
    const { result, requests, events } = await turn('supplement-during-review', RISKY, 'legacy', (request, step, chat) => {
      if (reviewer(request)) {
        const input = JSON.stringify(request.messages);
        if (++reviews === 1) { assert.match(input, /OLD-ANSWER/); addSupplement(chat.id, 'I live in Victoria.'); }
        else { assert.match(input, /I live in Victoria/); assert.match(input, /28 days/); assert.doesNotMatch(input, /OLD-ANSWER/); }
        return PASS;
      }
      return risky(step === 1 ? 'OLD-ANSWER: usually with written notice.' : 'In Victoria, usually with 28 days of notice.');
    });
    assert.deepEqual(requests.map(row => row.purpose), ['loop', 'independent-review', 'loop', 'independent-review']);
    assert.equal(result.normalizedReply.content, 'In Victoria, usually with 28 days of notice.');
    const stages = events.filter(event => /^goal-check:/.test(event.id || ''));
    assert.equal(stages.filter(event => event.status === 'completed').length, 1, 'only the new answer was accepted');
    assert.ok(stages.some(event => event.status === 'failed' && /superseded/.test(event.output || '')));
  });

  await t.test('what the host sends an answer back with stays part of the same turn', async () => {
    const { requests } = await turn('feedback-context', 'What does Model A cost, and how long does delivery take?', 'legacy', (_request, step) => {
      if (step <= 5) return text(tool, { page: step }, 'read-' + step);
      if (step === 6) return 'Model A costs 100 AUD.\n[UNCERTAIN: the delivery time]';
      if (step === 7) return text(tool, { page: 6 }, 'read-6');
      return 'Model A costs 100 AUD; delivery takes a week.';
    });
    const loops = requests.filter(row => row.purpose === 'loop'), before = JSON.parse(loops[5].messages), after = JSON.parse(loops[6].messages);
    assert.equal(after.length > before.length, true);
    assert.deepEqual(after.slice(0, before.length), before, 'everything sent before the feedback is byte-for-byte the same');
    assert.match(after.at(-1).content, /You marked this as not settled: "the delivery time"/);
  });

  await t.test('a continued assignment is told what its earlier run found', async () => {
    const member = request => /You are the internal/.test(request.system || String(request.systemPrompt || ''));
    const seen = [];
    let lead = 0;
    await turn('resume-member', 'Read my local notes about the fixture catalog and tell me the price of Model A.', 'legacy', (request, step) => {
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
      return /Internal assignments are closed for this turn/.test(JSON.stringify(request.messages)) ? 'I could not assign this; the notes were not read.' : invalid;
    });
    const loops = requests.filter(row => row.purpose === 'loop');
    assert.equal(loops.length <= 5, true, `the refusals are bounded: ${loops.length} requests`);
    assert.match(result.normalizedReply.content, /I could not assign this; the notes were not read/);
    assert.notEqual(result.normalizedReply.completion.outcome, 'completed');
  });

  await t.test('what a member\'s tools did is kept with the saved reply', async () => {
    const member = request => /You are the internal/.test(String(request.systemPrompt || ''));
    let lead = 0, memberStep = 0;
    const { result } = await turn('member-record', 'Read my local notes about the fixture catalog and tell me the price of Model A.', 'legacy', request => {
      if (member(request)) return ++memberStep === 1 ? text('file_read', { path: 'notes.txt' }, 'member-read') : 'The notes could not be read.';
      return ++lead === 1 ? text('route_task', { ...routeOptions(), role: 'lookup', task: 'Read notes.txt and report the price of Model A.' }, 'route-1') : 'The notes could not be read.';
    });
    const kept = result.normalizedReply.toolResults || [];
    const row = kept.find(entry => entry.toolCallId === 'job-1:member-read');
    assert.ok(row, 'the member\'s call is in the saved record: ' + JSON.stringify(kept.map(entry => entry.toolCallId)));
    assert.equal(row.toolName, 'file_read');
  });

  await t.test('an answer that was sent back is delivered with what stands against it when the allowance then ends', async () => {
    const objection = 'A notice period applies.', draft = 'You can always leave at once.';
    const { result, requests } = await turn('limit-returned', RISKY, 'legacy', (request, step) => {
      if (reviewer(request)) return JSON.stringify({ decision: 'revise', problems: [{ statement: draft, problem: objection, basis: 'Tenancy law' }] });
      if (step === 1) return risky(draft);
      // The allowance for work ends here (the delivery reserve remains): no new answer is ever written.
      request.onProviderResponse?.({ usage: { input_tokens: 380000 } });
      return text(tool, { page: 1 }, 'read-1');
    });
    assert.deepEqual(requests.map(row => row.purpose), ['loop', 'independent-review', 'loop']);
    const { content, completion } = result.normalizedReply;
    assert.ok(content.startsWith(draft) && content.includes(objection), content);
    assert.equal(completion.reason, 'LIMIT_DELIVERED');
  });

  await t.test('an answer delivered at a limit still says what it could not settle, and never shows the marker', async () => {
    const { result, requests } = await turn('limit-claim', 'Read the local fixture catalog and tell me the price of Model A.', 'legacy', (request, step) => {
      if (step === 1) return text(tool, { page: 1 }, 'read-1');
      request.onProviderResponse?.({ usage: { input_tokens: 380000 } });
      return 'Model A costs 100 AUD.\n[UNCERTAIN: whether tax is included]';
    });
    assert.deepEqual(requests.map(row => row.purpose), ['loop', 'loop'], 'the answer is not rewritten and nothing else is asked');
    const { content, completion } = result.normalizedReply;
    assert.match(content, /^Model A costs 100 AUD\.\n\n[\s\S]*whether tax is included$/);
    assert.doesNotMatch(content, /UNCERTAIN/);
    assert.deepEqual([completion.outcome, completion.reason], ['completed', 'LIMIT_DELIVERED']);
  });
});
