import { removeTraceFixtureHome } from '../../testSupport/traceFixtureHome.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_LOOP_CONTRACT } from '../../../shared/agent/loopContract.js';
import { createReplyDelivery, receiveReplyDelivery } from '../../../desktop-ui/replyDelivery.js';

const previousHome = process.env.MELO_HOME;
const home = mkdtempSync(join(tmpdir(), 'melo-prompt-pipeline-'));
process.env.MELO_HOME = home;
const { runChatAgentExecutionGraph } = await import('./chatExecutionRunner.js');
const { clearRegistry, registerTool } = await import('../../tools/registry.js');
const { enrichMessageWithMediaContext } = await import('../../media/index.js');
const { limitsFound } = await import('../../testSupport/messageReading.js');
const { createRequestContext } = await import('../../runtime/requestContext.js');
const { initialTurnPolicy } = await import('../../../shared/agent/turnAccess.js');
const { buildSkills, BUILTIN_SKILLS } = await import('../../domain/skill/skillService.js');
clearRegistry();
registerTool({
  id: 'test_reference', name: 'Test reference', description: 'Read a deterministic release note.',
  parametersSchema: { type: 'object', properties: {} }, requiresPermission: false,
  run: async () => ({ ok: true, output: 'Release year: 2024.', meta: { url: 'https://example.test/release', coverage: 'full-text' } }),
});
after(async () => {
  if (previousHome === undefined) delete process.env.MELO_HOME; else process.env.MELO_HOME = previousHome;
  await removeTraceFixtureHome(home);
});

/** The request context of a turn whose message was read and set these limits. */
const readContext = (question, ...limits) => {
  const interpretation = { ...limitsFound(...limits), text: question };
  return { ...createRequestContext({ home, chatId: 'test-chat', config: {} }), interpretation, requestToolPolicy: initialTurnPolicy(interpretation) };
};

function fixture(question) {
  const chat = { id: 'test-chat', title: 'test', mode: 'chat', projectId: null, agentId: 'main', messages: [{ id: 'user-1', role: 'user', content: question }] };
  return {
    config: { authMode: 'unset', apiKey: '', model: 'test-model', systemPrompt: 'Answer accurately.' },
    state: { projects: [], chats: [chat], tasks: [], approvals: [], artifacts: [], commandRuns: [], externalConnectors: [], agentProfiles: { main: { id: 'main', model: 'test-model', tools: [], channels: {} } }, projectAgentOverrides: {}, settings: { promptHistory: [] } },
    chat, workspace: { rootPath: '', exists: false, entries: [], filePaths: [] }, connectors: [], skills: [], latestUserMessage: question, agentId: 'main',
  };
}

// Since 2026-10-17 the per-turn sections (tools, uncertainty, language,
// retrieved materials, recall, thread snapshot) travel inside the latest user
// message so the system prompt stays cache-stable. Assertions about those
// sections look at the whole prompt the model received.
function fullPromptText(request) {
  const latestUser = [...(request.messages || [])].reverse().find(message => message.role === 'user');
  const content = latestUser?.content;
  const userText = Array.isArray(content) ? content.map(part => part?.text || '').join('\n') : String(content ?? '');
  return [request.systemPrompt, userText].join('\n\n');
}

test('retired Demon ignores legacy flags and strips new specs while file citations still work', async () => {
  const input = fixture('请整理这段文字（notes.txt 第 1 行）：已核对。');
  input.workspace.filePaths = ['notes.txt'];
  let prompt = '';
  const result = await runChatAgentExecutionGraph({
    ...input,
    demonMode: true, // Old clients and saved preferences cannot reactivate it.
    _dependencies: { getEmbedding: async () => null, createReply: async request => {
      prompt = request.systemPrompt;
      return '资料写道：<cite src="notes.txt" lines="1">已核对</cite>。\n<viz-spec>{"kind":"tree","nodes":[{"id":"root","label":"Legacy"}]}</viz-spec>';
    } },
  });
  assert.doesNotMatch(prompt, /Interactive visualization mode \(Demon\) is ENABLED/);
  assert.match(prompt, /Source citation mode is ENABLED/);
  assert.equal(result.normalizedReply.viz, null);
  assert.equal(result.normalizedReply.citations.length, 1);
  assert.doesNotMatch(result.normalizedReply.content, /viz-spec|Legacy/);

  const specOnly = await runChatAgentExecutionGraph({
    ...fixture('请整理这段文字。'), demonMode: true,
    _dependencies: { getEmbedding: async () => null, createReply: async () =>
      '<viz-spec>{"kind":"tree","nodes":[{"id":"root","label":"Legacy"}]}</viz-spec>' },
  });
  assert.equal(specOnly.normalizedReply.viz, null);
  assert.doesNotMatch(specOnly.normalizedReply.content, /viz-spec|Legacy/);
  assert.ok(specOnly.normalizedReply.content.trim());
});

test('real runner: an open point sends the Agent back once, and the only final speech text is the settled answer', async () => {
  let calls = 0;
  const events = [], prompts = [];
  const delivery = createReplyDelivery();
  const spoken = [];
  const input = fixture('When did the example ship?');
  input.config.activeLlmProfileId = 'test-connection';
  input.config.model = 'connection-default';
  input.state.agentProfiles.main.model = 'agent-pinned';
  const result = await runChatAgentExecutionGraph({
    ...input,
    onDelta: () => {},
    sseEmitter: (event, payload) => {
      events.push({ event, payload });
      const next = receiveReplyDelivery(delivery, event, payload);
      if (next.speechDelta) spoken.push(next.speechDelta);
      if (next.finalSpeechText) spoken.push(next.finalSpeechText);
    },
    _dependencies: { getEmbedding: async () => null, createReply: async request => {
      calls += 1; prompts.push(request);
      assert.equal(request.model, 'agent-pinned'); assert.equal(request.cacheScope, 'main:test-chat');
      assert.equal(events.some(event => event.event === 'reply_text'), false, 'nothing final is published before the answer is settled');
      const draft = [, 'It shipped in 2025. Keep the receipt.\n[UNCERTAIN: release year]', null, 'It shipped in 2024. Keep the receipt.'][calls];
      if (!draft) return `<tool_call>{"id":"call${calls}","name":"test_reference","arguments":{}}</tool_call>`;
      await request.onDelta?.({ delta: draft, text: draft });
      return draft;
    } },
  });
  assert.equal(calls, 3, 'the draft, the read it was sent back for, and the settled answer; no other request');
  assert.match(prompts[1].messages.at(-1).content, /release year/);
  assert.match(prompts[2].messages.at(-1).content, /Release year: 2024/);
  assert.equal(Object.hasOwn(result, 'answerConnection'), false, 'provider credentials remain in the private turn closure');
  assert.equal(result.normalizedReply.content, 'It shipped in 2024. Keep the receipt.');
  assert.deepEqual(spoken, [result.normalizedReply.content]);
  assert.equal(events.filter(event => event.event === 'reply_text').length, 1);
  assert.equal(result.toolResults[0].ok, true);
});

test('real runner: what stays open is said after the answer, which is delivered in full', async () => {
  let calls = 0;
  const result = await runChatAgentExecutionGraph({ ...fixture('When did the example ship?'), _dependencies: { getEmbedding: async () => null, createReply: async () => {
    if (++calls === 1) return '<tool_call>{"id":"call1","name":"test_reference","arguments":{}}</tool_call>';
    return 'It shipped in 2024.\n[UNCERTAIN: the month]';
  } } });
  assert.equal(calls, 3, 'one read, the answer, and one more round for the open point');
  assert.match(result.normalizedReply.content, /^It shipped in 2024\.\n\n.*the month/s);
  assert.equal(result.normalizedReply.completion.outcome, 'completed');
});

test('a greeting needs no tools; an answer about a serious matter is checked once and never spoken early', async () => {
  let calls = 0;
  const greeting = await runChatAgentExecutionGraph({
    ...fixture('hi'), _dependencies: { getEmbedding: async () => null, createReply: async () => { calls += 1; return 'Hello.'; } },
  });
  assert.equal(calls, 1);
  assert.equal(greeting.allowLiveSpeech, true);
  assert.deepEqual(greeting.visibleToolIds, []);
  const purposes = [];
  const writing = await runChatAgentExecutionGraph({
    ...fixture('帮我写一份药物剂量说明'), _dependencies: { getEmbedding: async () => null, createReply: async request => {
      purposes.push(request.purpose);
      if (request.purpose === 'independent-review') return '{"decision":"pass","problems":[]}';
      assert.ok(fullPromptText(request).includes(AGENT_LOOP_CONTRACT.uncertainty.rules[0]));
      return '需要更多已核实的信息。\n[HIGH RISK: 药物剂量]';
    } },
  });
  assert.deepEqual(purposes, ['loop', 'independent-review']);
  assert.equal(writing.normalizedReply.content, '需要更多已核实的信息。');
  assert.equal(writing.allowLiveSpeech, false);
});

test('unchanged successful tool loop stops without publishing XML as an answer', async () => {
  let calls = 0;
  const result = await runChatAgentExecutionGraph({
    ...fixture('What happened to the release?'), _dependencies: { getEmbedding: async () => null, createReply: async () => {
      calls += 1;
      return `<tool_call>{"id":"call${calls}","name":"test_reference","arguments":{}}</tool_call>`;
    } },
  });
  assert.equal(calls, 7, 'the last request asks for the answer and offers no tool');
  assert.match(result.normalizedReply.content, /several rounds brought nothing new/);
  assert.equal(result.normalizedReply.completion.reason, 'NO_PROGRESS');
  assert.doesNotMatch(result.normalizedReply.content, /<tool_call>/);
});

test('a confirmation in an existing conversation keeps tools available', async () => {
  const input = fixture('好');
  input.chat.messages.unshift(
    { id: 'prior-user', role: 'user', content: '请帮我生成一个 PDF' },
    { id: 'prior-assistant', role: 'assistant', content: '现在开始生成，可以吗？' },
  );
  const result = await runChatAgentExecutionGraph({
    ...input, _dependencies: { getEmbedding: async () => null, createReply: async () => '开始处理。' },
  });
  assert.equal(result.allowLiveSpeech, false);
  assert.ok(result.visibleToolIds.includes('test_reference'));
});

test('abort while an open point is settled emits no final text', async () => {
  const controller = new AbortController();
  const events = [];
  let work = 0;
  await assert.rejects(runChatAgentExecutionGraph({
    ...fixture('What is the release year?'), signal: controller.signal,
    sseEmitter: event => events.push(event),
    _dependencies: { getEmbedding: async () => null, createReply: async () => {
      if (++work === 1) return '<tool_call>{"id":"abort-read","name":"test_reference","arguments":{}}</tool_call>';
      if (work === 2) return 'It shipped in 2024.\n[UNCERTAIN: release year]';
      controller.abort(new Error('user stopped'));
      throw controller.signal.reason;
    } },
  }), /user stopped/);
  assert.equal(work, 3);
  assert.equal(events.includes('reply_text'), false);
});

test('negative search reaches the model, with no approval or native search', async () => {
  const input = fixture('水在标准大气压下的沸点是多少？不要搜索。');
  let calls = 0;
  const result = await runChatAgentExecutionGraph({
    ...input, context: readContext(input.latestUserMessage, 'noSearch'), _dependencies: { getEmbedding: async () => null, createReply: async request => {
      assert.equal(request.nativeWebSearchEnabled, false);
      calls += 1;
      return '100°C。';
    } },
  });
  assert.equal(calls, 1);
  assert.equal(input.state.approvals.length, 0);
  assert.equal(result.normalizedReply.content, '100°C。');
});

test('arithmetic, translation, follow-ups, files and URLs retain authorized tools', async () => {
  async function run(question, mutate = () => {}) {
    const input = fixture(question);
    mutate(input);
    return runChatAgentExecutionGraph({ ...input, _dependencies: { getEmbedding: async () => null, createReply: async () => '323' } });
  }
  const simple = await run('17乘以19等于多少？只回答数字。');
  assert.ok(simple.visibleToolIds.includes('test_reference'));
  for (const text of ['translate hello into Spanish', '计算17乘以19并保存到文件', '请读取 https://example.com', '帮我生成一个 PDF', '现在还有哪些步骤要继续？']) {
    const result = await run(text);
    assert.ok(result.visibleToolIds.includes('test_reference'), text);
  }
  const attachment = await run('17乘以19等于多少？', input => {
    input.chat.messages[0].attachments = [{ kind: 'image', url: 'data:image/png;base64,AAAA' }];
  });
  assert.ok(attachment.visibleToolIds.includes('test_reference'));
});

test('explicit no-network context prevents automatic remote media fetching', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error('unexpected network'); };
  try {
    const message = { attachments: [{ id: 'remote-link', kind: 'link', url: 'https://example.test/private' }], extractedMedia: [] };
    await enrichMessageWithMediaContext(message, { allowRemoteExtraction: false });
    assert.equal(calls, 0);
    assert.deepEqual(message.extractedMedia, []);
  } finally { globalThis.fetch = originalFetch; }
});

test('built-in and custom skills keep authorized tools available for calculations', async () => {
  const input = fixture('17乘以19等于多少？只回答数字。');
  input.skills = buildSkills(BUILTIN_SKILLS.map(skill => skill.id), []);
  const deps = { getEmbedding: async () => null, createReply: async () => '323' };
  const result = await runChatAgentExecutionGraph({ ...input, _dependencies: deps });
  assert.ok(result.visibleToolIds.includes('test_reference'));
  const custom = { id: 'custom-calculation', name: 'custom-calculation', type: 'executable', source: 'custom', enabled: true, systemPrompt: 'Use the custom workflow for calculations.' };
  input.skills = [custom];
  const protectedResult = await runChatAgentExecutionGraph({ ...input, _dependencies: deps });
  assert.ok(protectedResult.visibleToolIds.length > 0);
});

test('greetings skip embeddings and memory, while task confirmations still retrieve',async()=>{
 let embeddings=0;
 const deps={getEmbedding:async()=>{embeddings++;return null;},createReply:async()=> '你好。'};
 const greeting=await runChatAgentExecutionGraph({...fixture('你好'),_dependencies:deps});
 assert.equal(embeddings,0);assert.equal(greeting.memoryContext,'');assert.deepEqual(greeting.normalizedReply.memoryUsage,[]);
 const followup=fixture('好');
 followup.chat.messages.unshift({id:'prior',role:'assistant',content:'现在保存文件，可以吗？'});
 await runChatAgentExecutionGraph({...followup,_dependencies:deps});
 assert.equal(embeddings,1,'ongoing-task confirmation is not discarded as a greeting');
});

test('actual prompt gets a fact once, and only complete budget-surviving facts count as used',async()=>{
 const store=await import('../../memory/store.js');
 const {factId}=await import('../../memory/factPolicy.js');
 const chatId='test-chat', text='nebula preference: answer in Chinese', id=factId(chatId,text);
 const make=(value,key=id)=>({id:key,namespace:`chat:${chatId}`,kind:'session-fact',text:value,
  metadata:{chatId,scope:'chat',audience:'local',category:'preference'},createdAt:'2026-01-01T00:00:00Z'});
 store.replaceMemories([make(text)]);
 let prompt='';
 const result=await runChatAgentExecutionGraph({...fixture('Please recall my nebula preference.'),_dependencies:{getEmbedding:async()=>null,createReply:async req=>{prompt=fullPromptText(req);return '已记住。';}}});
 assert.equal(prompt.split(text).length-1,1,'one fact must have exactly one prompt representation');
 assert.equal(result.normalizedReply.memoryUsage.filter(r=>r.id===id).length,1);
 assert.equal(store.getMemoriesByIds([id])[0].metadata.useCount,1);
 // A single long fact is clipped by the existing session-memory budget. The
 // whole fact must not be claimed as used just because its first 80 chars fit.
 const huge='nebula '+('This is a very long saved preference. '.repeat(2500));
 const hugeId=factId(chatId,huge);
 store.replaceMemories([make(huge,hugeId)]);
 const clipped=await runChatAgentExecutionGraph({...fixture('Please recall my nebula preference.'),_dependencies:{getEmbedding:async()=>null,createReply:async()=> '内容过长。'}});
 assert.equal(clipped.normalizedReply.memoryUsage.some(r=>r.id===hugeId),false);
 assert.equal(store.getMemoriesByIds([hugeId])[0].metadata.useCount,undefined);
 assert.equal(store.getHitStats({memoryIds:[hugeId]})[0]?.goodOutcomes,0);
});

test('a calculation can execute a calculator and blanket tool refusal executes nothing', async () => {
  let executed=0;
  const {unregisterTool}=await import('../../tools/registryCore.js');
  registerTool({id:'calculator',name:'Calculator fixture',description:'Calculate',parametersSchema:{type:'object',properties:{}},requiresPermission:false,
    run:async()=>{executed++;return {ok:true,output:'323'};}});
  try {
    for (const question of ['17*19', '不要使用工具，17*19']) {
      const start=executed; let requests=0;
      const result=await runChatAgentExecutionGraph({...fixture(question),context:readContext(question,...(question.startsWith('不要')?['noTools']:[])),_dependencies:{getEmbedding:async()=>null,createReply:async request=>{
        return ++requests===1 ? '<tool_call>{"id":"calc","name":"calculator","arguments":{}}</tool_call>' : '323';
      }}});
      assert.equal(executed-start,question.startsWith('不要')?0:1);
      assert.equal(result.visibleToolIds.includes('calculator'),!question.startsWith('不要'));
    }
  } finally {unregisterTool('calculator');}
});

test('actual runner: an answer that says what is missing goes on with the tools instead of ending the turn', async () => {
  const input = fixture('Inspect the project and report its release year.');
  let work = 0;
  const result = await runChatAgentExecutionGraph({ ...input, _dependencies: { getEmbedding: async () => null, createReply: async () => {
    work++;
    if (work === 1) return 'I have not opened the project yet.\n[UNCERTAIN: the release year]';
    if (work === 2) return '<tool_call>{"id":"inspect","name":"test_reference","arguments":{}}</tool_call>';
    return 'The project release year is 2024.';
  } } });
  assert.equal(work, 3);
  assert.equal(result.normalizedReply.completion.outcome, 'completed');
  assert.equal(result.normalizedReply.content, 'The project release year is 2024.');
});

test('actual runner uses one tool-free progress report after the task round limit', async () => {
  const input = fixture('Inspect every project record and report all findings.');
  input.state.agentProfiles.main.collaboration = { maxTaskIterations: 2 };
  let work = 0, reports = 0;
  const result = await runChatAgentExecutionGraph({ ...input, _dependencies: { getEmbedding: async () => null, createReply: async request => {
    if (request.purpose === 'limit-delivery') {
      reports++;
      assert.equal(request.nativeWebSearchEnabled, false);
      assert.ok(!request.tools?.length);
      return 'Read two records. More records remain; continue by checking the rest.';
    }
    work++;
    return `<tool_call>{"id":"read-${work}","name":"test_reference","arguments":{}}</tool_call>`;
  } } });
  assert.equal(work, 2); assert.equal(reports, 1);
  assert.equal(result.normalizedReply.completion.outcome, 'partial');
  assert.equal(result.normalizedReply.completion.reason, 'LIMIT_DELIVERED');
  assert.equal(result.normalizedReply.completion.limitReason, 'ROUND_LIMIT');
  assert.match(result.normalizedReply.content, /^Read two records\. More records remain; continue by checking the rest\./, 'the progress report reaches the user as it was written');
});

test('an ordinary answer is delivered without a check of its own: one request, no check stage', async () => {
  const stages = [];
  let requests = 0;
  const result = await runChatAgentExecutionGraph({ ...fixture('Explain how a tree grows.'), sseEmitter: (event, payload) => {
    if (event === 'execution_event' && payload.id?.startsWith('goal-check:')) stages.push(payload);
  }, _dependencies: { getEmbedding: async () => null, createReply: async () => { requests++; return 'A tree grows by forming new cells.'; } } });
  assert.equal(requests, 1);
  assert.equal(result.normalizedReply.content, 'A tree grows by forming new cells.');
  assert.equal(result.normalizedReply.completion.outcome, 'completed');
  assert.deepEqual(stages, []);
});

async function preparedTurn(question, { history = [], skills = [], connectors = [], context } = {}) {
  const input = fixture(question);
  input.chat.messages.unshift(...history.map(([role, content], i) => ({ role, content, id: 'past-' + i })));
  let prompt;
  const result = await runChatAgentExecutionGraph({ ...input, skills, connectors, context, _dependencies: {
    getEmbedding: async () => null,
    createReply: async request => {
      prompt ??= fullPromptText(request);
      return 'Done.';
    },
  } });
  return { prompt, result };
}

test('a blanket tool prohibition removes conflicting approval and connector advertisements', async () => {
  const connectors = [{ id: 'alpha', type: 'external-mcp', name: 'Alpha', enabled: true, prompt: 'ALPHA_PROMPT', manifest: { tools: [{ name: 'alpha_call' }] } }];
  const text = 'Do not use tools. Only say OK.';
  const { result, prompt } = await preparedTurn(text, { connectors, context: readContext(text, 'noTools') });
  assert.deepEqual(result.visibleToolIds, []);
  assert.match(prompt, /explicitly prohibited tools/);
  assert.doesNotMatch(prompt, /Curated local commands are available|External connector tools are available|ALPHA_PROMPT/);
});

test('prompt skills only activate on words of the user, and stay for the message that follows them', async () => {
  const deploy = { id: 'publish-helper', name: 'Publisher', type: 'prompt', enabled: true, triggers: ['deploy'], systemPrompt: 'DEPLOY_INSTRUCTIONS' };
  const skills = [deploy, { ...deploy, id: 'audit-helper', name: 'Auditor', triggers: ['audit'], systemPrompt: 'AUDIT_INSTRUCTIONS' }];
  const history = [['user', 'Please deploy my package.'], ['assistant', 'I will also audit it.']];
  const context = { ...readContext('Calculate 17 times 19.'), interpretation: { ok: true, text: 'Calculate 17 times 19.', modes: { continuation: 'model' }, value: { continuation: { continuesPrevious: false } } } };
  for (const extra of [{ history, context }, { history: [...history, ['user', 'Thanks.'], ['assistant', 'You are welcome.']] }]) {
    const { prompt } = await preparedTurn('Calculate 17 times 19.', { ...extra, skills });
    assert.doesNotMatch(prompt, /DEPLOY_INSTRUCTIONS|AUDIT_INSTRUCTIONS/);
  }
  for (const text of ['Please deploy the package.', 'retry']) {
    const { prompt } = await preparedTurn(text, { history, skills });
    assert.match(prompt, /DEPLOY_INSTRUCTIONS/, text);
    assert.doesNotMatch(prompt, /AUDIT_INSTRUCTIONS/, text);
  }
});

test('an explicitly named authorized executable skill survives catalog crowding and stays a tool', async () => {
  const skills = Array.from({ length: 18 }, (_, i) => ({
    id: 'basic-' + i, name: 'Basic ' + i, type: 'executable', enabled: true, source: 'melo-bundle',
  }));
  skills.push({ id: 'publish-helper', name: 'Publisher', type: 'executable', enabled: true,
    triggers: ['deploy'], systemPrompt: 'PRIVATE_EXECUTABLE_BODY' });
  const { result, prompt } = await preparedTurn('Use publish-helper for this package.', { skills });
  assert.ok(result.visibleToolIds.includes('skill:publish-helper'));
  assert.doesNotMatch(prompt, /PRIVATE_EXECUTABLE_BODY/);
});
