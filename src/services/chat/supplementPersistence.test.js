// 2026-10-18 audit L1: a supplement typed mid-turn is appended to the stored
// question's content AND its blocks, so the UI (messageVisibleText) and the
// next turn's model history both carry it. Runs the real sendChatMessage
// persistence path with the mocked model.
import { drainPostTurnTasks } from '../../runtime/postTurnTasks.js';
import { removeTraceFixtureHome } from '../../testSupport/traceFixtureHome.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import https from 'node:https';
import { EventEmitter } from 'node:events';

const ORIGINAL_MELO_HOME = process.env.MELO_HOME;
const ORIGINAL_MOCK_RESPONSE = process.env.MELO_MOCK_RESPONSE;
const TEST_HOME = mkdtempSync(join(tmpdir(), 'melo-supplement-e2e-'));
for (const dir of ['desktop', 'desktop/agents', 'desktop/threads']) mkdirSync(join(TEST_HOME, dir), { recursive: true });

writeFileSync(join(TEST_HOME, 'desktop', 'state.json'), JSON.stringify({
  projects: [],
  chats: [{ id: 'sup-chat-1', title: 'supplement-test', mode: 'chat', projectId: null, agentId: 'main', source: 'desktop', chatType: 'private', messages: [], sessionMemory: [] }],
  tasks: [], approvals: [], artifacts: [], commandRuns: [], externalConnectors: [], externalToolRuns: [],
  agentProfiles: { main: { id: 'main', name: 'main', model: 'gpt-4o', identity: '', soulMd: '', tools: [], skills: [], channels: {} } },
  projectAgentOverrides: {},
  settings: { selectedProjectId: null, selectedChatId: null, selectedAgentId: 'main', selectedConnectorId: null, selectedFilePath: null,
    activeMode: 'chat', promptHistory: [], enabledConnectorIds: [], enabledSkillIds: [], customSkills: [] },
}));

process.env.MELO_HOME = TEST_HOME;
process.env.MELO_MOCK_RESPONSE = 'mock-reply';
// The one mocked reply is no reading, and a turn whose limits went unread is held for the user.
process.env.MELO_INTERPRETATION = 'rules';
const { sendChatMessage } = await import('./sendChatMessage.js');
const { _setLookupForTests } = await import('../../web/networkGuard.js');

/** Every way a link in a message could reach the network: a name lookup, a page request, fetch. */
function watchNetwork(t,onPageRequest=()=>{throw new Error('unexpected request');}){
  const seen={lookups:0,requests:0,aborts:0};
  _setLookupForTests(async()=>{seen.lookups++;return [{address:'8.8.8.8',family:4}];});
  t.after(()=>_setLookupForTests(null));
  t.mock.method(globalThis,'fetch',async()=>{seen.requests++;throw new Error('unexpected request');});
  t.mock.method(https,'request',(url,{signal})=>{
    seen.requests++;
    const request=new EventEmitter();
    request.end=()=>{};
    signal.addEventListener('abort',()=>{seen.aborts++;request.emit('error',signal.reason);},{once:true});
    queueMicrotask(onPageRequest);
    return request;
  });
  return seen;
}
const { beginSupplements, addSupplement, takeSupplements, endSupplements } = await import('./supplements.js');
const { loadState } = await import('../../state/stateStore.js');
const { messageVisibleText } = await import('../../domain/message/messageBlocks.js');
const { buildModelMessagesFromChat } = await import('./messageBuilder.js');
const { searchHistory, _resetConversationIndexForTests } = await import('../../memory/conversationIndex.js');

after(async () => {
  await drainPostTurnTasks(TEST_HOME);
  await removeTraceFixtureHome(TEST_HOME);
  if (ORIGINAL_MELO_HOME === undefined) delete process.env.MELO_HOME; else process.env.MELO_HOME = ORIGINAL_MELO_HOME;
  if (ORIGINAL_MOCK_RESPONSE === undefined) delete process.env.MELO_MOCK_RESPONSE; else process.env.MELO_MOCK_RESPONSE = ORIGINAL_MOCK_RESPONSE;
});

test('a used supplement lands in the stored question content, its blocks, the visible text, the next turn history and the search index', { timeout: 60000 }, async () => {
  _resetConversationIndexForTests();
  // The route begins the run; the agent loop takes the supplement before its
  // next model call. Simulate that: the supplement is already "used" when
  // the reply is persisted.
  beginSupplements('sup-chat-1');
  const supplemental = addSupplement('sup-chat-1', '改成五言绝句');
  takeSupplements('sup-chat-1');
  try {
    const result = await sendChatMessage({ chatId: 'sup-chat-1', content: '写一首关于秋天的诗', mode: 'chat', skipBootstrap: true });
    assert.ok(result.assistantMessage);
    assert.deepEqual(result.assistantMessage.metadata.usedSupplementIds, [supplemental.id]);
  } finally {
    endSupplements('sup-chat-1');
  }
  const state = await loadState({ home: TEST_HOME });
  const chat = state.chats.find(entry => entry.id === 'sup-chat-1');
  const question = chat.messages.find(message => message.role === 'user');
  assert.match(question.content, /写一首关于秋天的诗\n\n补充：改成五言绝句$/);
  assert.ok(Array.isArray(question.blocks) && question.blocks.length, 'blocks were rebuilt');
  assert.match(messageVisibleText(question), /改成五言绝句/, 'the UI text (blocks first) shows the supplement');
  // Next turn: the model history built from the stored chat carries the supplement.
  const nextTurn = { ...chat, messages: [...chat.messages, { id: 'next', role: 'user', content: '再来一首' }] };
  const history = buildModelMessagesFromChat(nextTurn, { windowTokens: 60000 });
  const sent = history.find(message => message.role === 'user' && /秋天/.test(typeof message.content === 'string' ? message.content : JSON.stringify(message.content)));
  assert.ok(sent, 'the original question is in the next turn history');
  assert.match(typeof sent.content === 'string' ? sent.content : JSON.stringify(sent.content), /改成五言绝句/);
  // L19: the stored (amended) question is what got indexed.
  const hits = searchHistory('五言绝句', { audience: 'desktop' });
  assert.ok(hits.some(hit => hit.messageId === question.id), 'the supplement is searchable');
});

test('a saved provider failure preserves amendments on the original question, including on replay', async () => {
  const chatId = 'sup-chat-1', requestId = 'saved-failure';
  beginSupplements(chatId);
  addSupplement(chatId, '保留已经读到的补充');
  takeSupplements(chatId);
  const options = { chatId, requestId, content: '保存失败回复', skipBootstrap: true };
  let attempts = 0;
  try {
    const result = await sendChatMessage({ ...options, onDelta: async () => {
      attempts++;
      throw Object.assign(new Error('synthetic upstream failure'), { code: 'PROVIDER_ERROR' });
    } });
    assert.equal(attempts, 1);
    assert.equal(result.outcome, 'failed');
    assert.equal(result.messageSaved, true);
    assert.ok(result.assistantMessage.metadata.executionError);
    const second = await sendChatMessage(options);
    assert.equal(second.replayed, true);
    assert.equal(second.outcome, 'failed');
    assert.equal(second.assistantMessage.id, result.assistantMessage.id);
  } finally {
    endSupplements(chatId);
  }
  const state = await loadState({ home: TEST_HOME });
  const questions = state.chats.find(chat => chat.id === chatId).messages.filter(m => m.role === 'user' && m.content.startsWith(options.content));
  assert.equal(questions.length, 1);
  assert.equal(messageVisibleText(questions[0]), '保存失败回复\n\n补充：保留已经读到的补充');
});

test('real HTTP and SSE handlers in memory bind amendments and replay the committed reply', async () => {
  const { createRequestContext } = await import('../../runtime/requestContext.js');
  const { runWithRequestContext } = await import('../../runtime/requestScope.js');
  const { handleChatRoutes } = await import('../../http/chatRoutes.js');
  const { Readable } = await import('node:stream');
  const { EventEmitter } = await import('node:events');
  const post = async (pathname, body, onWrite, headers = {}) => {
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: 'POST', headers });
    let code, raw = '';
    const response = Object.assign(new EventEmitter(), {
      setHeader() {},
      writeHead(value) { code = value; },
      write(chunk) { raw += chunk; onWrite?.(raw); return true; },
      end(chunk = '') { raw += chunk; this.writableFinished = true; this.writableEnded = true; },
    });
    const context = createRequestContext({ home: TEST_HOME });
    await runWithRequestContext(context, () => handleChatRoutes(request, response, { pathname }));
    assert.ok(response.writableFinished, 'the route ended the response');
    return { code, raw };
  };
  const body = { chatId: 'sup-chat-1', requestId: 'in-process', content: '不要联网，hello' };
  const recover = {'x-melo-replay-only':'1'};
  await assert.rejects(post('/api/chat/send/stream', {...body,chatId:''}), {code:'INVALID_CHAT_ID'});
  for (const path of ['/api/chat/send', '/api/chat/send/stream']) {
    const missing = await post(path, {...body,requestId:'lost-before-admission'}, null, recover);
    assert.match(missing.raw, /"code":"REQUEST_INTERRUPTED"/);
    assert.doesNotMatch(missing.raw, /"assistantMessage":/);
  }
  const untouched = await loadState({home:TEST_HOME});
  assert.equal(untouched.chatRuns?.some(r=>r.requestId === 'lost-before-admission') ?? false,false);
  const amend = { ...body, supplementId: 'extra-1', content: 'adjust it' };
  const started = Promise.withResolvers();
  const stream = post('/api/chat/send/stream', body, raw => {
    if (raw.includes('event: started')) started.resolve();
  });
  await Promise.race([started.promise, stream]);
  const acks = await Promise.all([amend, amend, { ...amend, requestId: 'not-this-turn' }].map(input => post('/api/chat/supplement', input)));
  assert.deepEqual(acks.map(ack => ack.code), [200, 200, 409]);
  for (const ack of acks.slice(0, 2)) assert.equal(JSON.parse(ack.raw).id, 'extra-1');
  const oversized = await post('/api/chat/supplement',{...amend, supplementId:'too-long',content:'a'.repeat(4000)+'不要联网'});
  const result = await stream;
  assert.equal(oversized.code,413);
  assert.equal(JSON.parse(oversized.raw).code,'SUPPLEMENT_TOO_LONG');
  assert.equal(result.code, 200);
  const done = JSON.parse(result.raw.split('event: done\ndata: ')[1].split('\n')[0]);
  assert.equal(done.requestId, body.requestId);
  assert.equal(done.outcome, 'completed');
  assert.equal(done.messageSaved, true);
  assert.ok(done.bootstrap.settings);
  assert.deepEqual([...done.usedSupplementIds, ...done.unusedSupplementIds], ['extra-1']);
  assert.equal(done.supplementRequiresReview,true);
  assert.equal((await post('/api/chat/supplement', amend)).code, 409);
  const replay = JSON.parse((await post('/api/chat/send', body)).raw);
  assert.equal(replay.replayed, true);
  assert.equal(replay.outcome, done.outcome);
  assert.equal(replay.assistantMessage.id, done.assistantMessage.id);
  assert.ok(replay.bootstrap.settings);
  assert.equal(replay.assistantMessage.metadata.supplementRequiresReview,true);
  const again = await post('/api/chat/send/stream', body, null, recover);
  const repeated = JSON.parse(again.raw.split('event: done\ndata: ')[1].split('\n')[0]);
  assert.equal(repeated.replayed, true);
  assert.equal(repeated.supplementRequiresReview, true, 'an idempotent replay cannot authorize another request');
  assert.deepEqual(repeated.usedSupplementIds, done.usedSupplementIds);
  const saved = repeated.bootstrap.activeChat.messages.find(row => row.id === done.assistantMessage.id);
  assert.equal(saved.metadata.turnRequestId, body.requestId);
  assert.deepEqual(saved.metadata.usedSupplementIds, done.usedSupplementIds);
});

for (const failed of [false, true]) {
  test(`a home alias keeps the consumed supplement on a saved ${failed ? 'failure' : 'reply'}`, async t => {
    const { mkdtemp, symlink, rm } = await import('node:fs/promises');
    const { createRequestContext } = await import('../../runtime/requestContext.js');
    const { runWithRequestContext } = await import('../../runtime/requestScope.js');
    const dir = await mkdtemp(join(tmpdir(), 'melo-supplement-alias-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const home = join(dir, 'home');
    await symlink(TEST_HOME, home, 'junction');
    const chatId = 'sup-chat-1', requestId = 'alias-' + (failed ? 'failure' : 'reply');
    const context = createRequestContext({ home, chatId, requestId });
    const run = beginSupplements(chatId, context);
    t.after(() => endSupplements(chatId, run));
    runWithRequestContext(context, () => {
      const entry = addSupplement(chatId, '仅追加一次', { requestId, supplementId: 'alias-note' });
      assert.equal(entry.id, 'alias-note');
      assert.deepEqual(takeSupplements(chatId), [entry]);
    });
    const options = { chatId, requestId, context, content: requestId, skipBootstrap: true };
    if (failed) options.onDelta = async () => { throw Object.assign(new Error('fixture failure'), { code: 'PROVIDER_ERROR' }); };
    const result = await sendChatMessage(options);
    assert.equal(result.messageSaved, true);
    assert.ok(result.assistantMessage.id);
    assert.equal(Boolean(result.assistantMessage.metadata?.executionError), failed);
    let extraExecutions = 0;
    const replay = await sendChatMessage({ ...options, onDelta: () => { extraExecutions++; } });
    assert.equal(replay.replayed, true);
    assert.equal(extraExecutions, 0);
    assert.deepEqual(replay.assistantMessage.metadata.usedSupplementIds, ['alias-note']);
    const state = await loadState({ home: TEST_HOME });
    const questions = state.chats.find(chat => chat.id === chatId).messages.filter(m => m.role === 'user' && m.content.startsWith(requestId));
    assert.equal(questions.length, 1);
    assert.equal(questions[0].content, requestId + '\n\n补充：仅追加一次');
    assert.equal(messageVisibleText(questions[0]), questions[0].content);
  });
}

test('lost delivery followed by same-payload replay cannot repeat an external write', async t => {
  const { appendFile, readFile } = await import('node:fs/promises');
  const chatId = 'sup-chat-1', requestId = 'lost-delivery';
  const run = beginSupplements(chatId);
  t.after(() => endSupplements(chatId, run));
  const entry = addSupplement(chatId, 'include the appendix');
  takeSupplements(chatId);
  const output = join(TEST_HOME, 'write-counter.txt');
  let executions = 0;
  const send = () => {
    let written = false;
    return sendChatMessage({ chatId, requestId, content:'save the report', skipBootstrap:true,
      onDelta: async () => {
        if (written) return;
        written = true;
        executions++;
        await appendFile(output, 'saved\n');
      } });
  };
  await send(); // Simulate the client losing the committed reply.
  assert.equal(executions, 1);
  const retry = await send();
  assert.equal(retry.replayed, true);
  assert.deepEqual(retry.assistantMessage.metadata.usedSupplementIds, [entry.id]);
  assert.equal(executions, 1);
  assert.equal(await readFile(output, 'utf8'), 'saved\n');
});


test('delivery: automatic continuation persists to A without navigating away from B',async()=>{
  const {updateStateAtomically}=await import('../../state/stateStore.js');
  const {validateChatRequest}=await import('./requestContract.js');
  const options={chatId:'sup-chat-1',mode:'chat',content:'automatic',requestId:'continuation-7',preserveSelection:true,skipBootstrap:true};
  await updateStateAtomically(state=>{
    const chat=state.chats.find(c=>c.id==='sup-chat-1');
    state.chats.push({...chat,id:'visible-b',messages:[],title:'visible',mode:'chat'});
    state.settings.selectedChatId='visible-b';
    state.settings.activeView='projects';
  },{home:TEST_HOME});
  await sendChatMessage(options);
  const state=await loadState({home:TEST_HOME});
  assert.equal(state.settings.selectedChatId,'visible-b');
  assert.equal(state.settings.activeView,'projects');
  assert.equal(state.chats.find(c=>c.id==='visible-b').messages.length,0);
  assert.equal(state.chats.find(c=>c.id==='sup-chat-1').messages.filter(m=>m.content==='automatic').length,1);
  assert.equal((await sendChatMessage(options)).replayed,true);
  assert.throws(()=>validateChatRequest({...options,preserveSelection:'true'}),/boolean/);
});

test('guard: server rejects a stale continuation before user-message or model dispatch',async()=>{
  const {getDesktopBootstrap}=await import('../desktop/bootstrap.js');
  const {updateStateAtomically}=await import('../../state/stateStore.js');
  const {validateChatRequest}=await import('./requestContract.js');
  const chatId='sup-chat-1';
  const old=(await getDesktopBootstrap()).chats.find(c=>c.id===chatId);
  assert.match(old.continuationKey,/^[a-f0-9]{64}$/);
  const options={chatId,mode:old.mode,content:'held instruction',requestId:'follow-stale',
    preserveSelection:true,continuationKey:old.continuationKey,skipBootstrap:true};
  assert.throws(()=>validateChatRequest({...options,continuationKey:'bogus'}),/continuationKey/);
  await updateStateAtomically(state=>{state.agentProfiles.main.model='changed-project-target';},{home:TEST_HOME});
  const current=(await getDesktopBootstrap()).chats.find(c=>c.id===chatId);
  assert.notEqual(current.continuationKey,old.continuationKey);
  let events=0;
  await assert.rejects(sendChatMessage({...options,onDelta:()=>events++}),{code:'CONTINUATION_CHANGED'});
  const updated=await loadState({home:TEST_HOME});
  assert.equal(events,0);
  assert.equal(updated.chats.find(c=>c.id===chatId).messages.some(m=>m.content==='held instruction'),false);
  const sent=await sendChatMessage({...options,requestId:'follow-live',continuationKey:current.continuationKey});
  assert.ok(sent.assistantMessage.id);
});

test('unchanged chat settings cannot authorize a delayed continuation after a newer turn',async()=>{
  const {getDesktopBootstrap}=await import('../desktop/bootstrap.js');
  const chatId='sup-chat-1', origin={chatId,mode:'chat',requestId:'window-one',content:'old topic',skipBootstrap:true};
  await sendChatMessage(origin);
  const target=(await getDesktopBootstrap()).chats.find(c=>c.id===chatId);
  const follow={...origin,requestId:'window-follow',content:'dependent note',preserveSelection:true,
    continuationKey:target.continuationKey,continuationOf:origin.requestId};
  await sendChatMessage({...origin,requestId:'window-two',content:'new topic'});
  let events=0;
  await assert.rejects(sendChatMessage({...follow,onDelta:()=>events++}),{code:'CONTINUATION_CHANGED',statusCode:409});
  assert.equal(events,0);
  const chat=(await loadState({home:TEST_HOME})).chats.find(c=>c.id===chatId);
  assert.equal(chat.messages.some(m=>m.content===follow.content),false);
});

test('the source turn is part of validation and idempotency, including on replay',async()=>{
  const {validateChatRequest,chatRequestFingerprint}=await import('./requestContract.js');
  const follow={chatId:'sup-chat-1',requestId:'bound-follow',content:'follow',mode:'chat',preserveSelection:true,
    continuationKey:'8'.repeat(64),continuationOf:'prior'};
  for(const patch of [{continuationOf:''},{continuationOf:'bad id'},{continuationOf:follow.requestId},{continuationKey:undefined}]){
    assert.throws(()=>validateChatRequest({...follow,...patch}),{code:'INVALID_CONTINUATION_KEY'});
  }
  assert.notEqual(chatRequestFingerprint(follow),chatRequestFingerprint({...follow,continuationOf:'different'}));
  assert.equal(chatRequestFingerprint({...follow,continuationOf:null}),chatRequestFingerprint({...follow,continuationOf:undefined}));
});

test('a real committed parent accepts a single continuation and replays it without changing the target',async()=>{
  const {getDesktopBootstrap}=await import('../desktop/bootstrap.js');
  const chatId='sup-chat-1', origin={chatId,mode:'chat',requestId:'verified-parent',content:'hello',skipBootstrap:true};
  const parent=await sendChatMessage(origin);
  assert.equal(parent.outcome,'completed');
  const target=(await getDesktopBootstrap()).chats.find(c=>c.id===chatId);
  const follow={...origin,requestId:'bound-child',content:'ok',preserveSelection:true,
    continuationKey:target.continuationKey,continuationOf:origin.requestId};
  const child=await sendChatMessage(follow);
  const replay=await sendChatMessage(follow);
  assert.equal(replay.replayed,true);
  assert.equal(replay.assistantMessage.id,child.assistantMessage.id);
  await assert.rejects(sendChatMessage({...follow,continuationOf:'someone-else'}),{code:'REQUEST_ID_CONFLICT'});
  await assert.rejects(sendChatMessage({...follow,requestId:'bound-sibling'}),{code:'CONTINUATION_CHANGED'});
  const chat=(await loadState({home:TEST_HOME})).chats.find(c=>c.id===chatId);
  assert.equal(chat.messages.filter(m=>m.metadata?.turnRequestId===follow.requestId&&m.role==='user').length,1);
});

test('an accepted network revocation prevents URL preprocessing before model dispatch',async t=>{
  const chatId='sup-chat-1',requestId='preprocess-revocation',home=TEST_HOME;
  const content='请阅读 https://example.org/original-preprocess-check';
  const run=beginSupplements(chatId,{requestId,home},content);
  t.after(()=>endSupplements(chatId,run));
  const network=watchNetwork(t);
  assert.ok(addSupplement(chatId,'不要联网',{requestId,supplementId:'ban',home}));
  await sendChatMessage({chatId,requestId,content,skipBootstrap:true});
  assert.deepEqual(network,{lookups:0,requests:0,aborts:0});
});

test('a revocation during URL extraction aborts only its own live network work',async t=>{
  const chatId='sup-chat-1',requestId='during-preprocessing',home=TEST_HOME;
  const content='请阅读 https://example.org/live-preprocess-check';
  const run=beginSupplements(chatId,{requestId,home},content);
  t.after(()=>endSupplements(chatId,run));
  const {remoteMediaSignal}=await import('./supplements.js');
  const other=beginSupplements(chatId,{requestId:'different',home},'hello');
  t.after(()=>endSupplements(chatId,other));
  const network=watchNetwork(t,()=>assert.ok(addSupplement(chatId,'不要联网',{requestId,supplementId:'cancel',home})));
  await sendChatMessage({chatId,requestId,content,skipBootstrap:true});
  assert.deepEqual(network,{lookups:1,requests:1,aborts:1});
  assert.equal(remoteMediaSignal(chatId,{home,requestId:'different'}).aborted,false);
});

test('a supplemental ban on network requests stops link preprocessing before any fetch',async t=>{
  const chatId='sup-chat-1',requestId='request-ban',home=TEST_HOME;
  const content='请阅读 https://example.org/no-network-request-probe';
  const run=beginSupplements(chatId,{requestId,home},content);
  t.after(()=>endSupplements(chatId,run));
  const network=watchNetwork(t);
  assert.ok(addSupplement(chatId,'不要发出任何网络请求',{requestId,supplementId:'block-network',home}));
  await sendChatMessage({chatId,requestId,content,skipBootstrap:true});
  assert.deepEqual(network,{lookups:0,requests:0,aborts:0});
});

test('a quoted link in an explicit denial never starts attachment prefetch',async t=>{
  const network=watchNetwork(t);
  await sendChatMessage({chatId:'sup-chat-1',requestId:'deny-quoted-url',content:'请勿点开此链接 “https://example.org/no-prefetch”',skipBootstrap:true});
  assert.deepEqual(network,{lookups:0,requests:0,aborts:0});
});

test('the persisted restriction survives a delayed continuation with a valid parent and unchanged key',async t=>{
  const {getDesktopBootstrap}=await import('../desktop/bootstrap.js');
  const chatId='sup-chat-1', requestId='restricted-parent', home=TEST_HOME;
  const content='不要联网，hello';
  const run=beginSupplements(chatId,{requestId,home},content);
  t.after(()=>endSupplements(chatId,run));
  const note = {requestId,home,supplementId:'one'};
  assert.ok(addSupplement(chatId,'adjust it',note));
  const parent=await sendChatMessage({chatId,requestId,content,mode:'chat',skipBootstrap:true});
  assert.equal(parent.outcome,'completed');
  assert.equal(parent.assistantMessage.metadata.supplementRequiresReview,true);
  assert.ok(addSupplement(chatId,'adjust it',note),'an accepted id remains idempotent');
  assert.equal(addSupplement(chatId,'after commit',{...note,supplementId:'two'}),null);
  endSupplements(chatId,run);
  const target=(await getDesktopBootstrap()).chats.find(c=>c.id===chatId);
  for (const continuationOf of [requestId,undefined]) {
    const follow={chatId,requestId:continuationOf?'restricted-child':'legacy-child',content:'dependent paid instruction',
      mode:'chat',preserveSelection:true,continuationKey:target.continuationKey,continuationOf,skipBootstrap:true};
    await assert.rejects(sendChatMessage(follow),{code:'CONTINUATION_CHANGED'});
  }
  const chat=(await loadState({home})).chats.find(c=>c.id===chatId);
  assert.equal(chat.messages.some(m=>m.content==='dependent paid instruction'),false);
});
