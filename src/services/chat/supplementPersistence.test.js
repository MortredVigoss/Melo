// 2026-10-18 audit L1: a supplement typed mid-turn is appended to the stored
// question's content AND its blocks, so the UI (messageVisibleText) and the
// next turn's model history both carry it. Runs the real sendChatMessage
// persistence path with the mocked model.
import { removeTraceFixtureHome } from '../../testSupport/traceFixtureHome.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
const { sendChatMessage } = await import('./sendChatMessage.js');
const { beginSupplements, addSupplement, takeSupplements, endSupplements } = await import('./supplements.js');
const { loadState } = await import('../../state/stateStore.js');
const { messageVisibleText } = await import('../../domain/message/messageBlocks.js');
const { buildModelMessagesFromChat } = await import('./messageBuilder.js');
const { searchHistory, _resetConversationIndexForTests } = await import('../../memory/conversationIndex.js');

after(async () => {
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
