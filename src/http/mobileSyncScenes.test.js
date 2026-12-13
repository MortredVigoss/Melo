import test from 'node:test';
import assert from 'node:assert/strict';
import { preloadMobileScenes, verifiedMobileScenes } from './mobileSyncRoutes.js';
import { refreshPortableWorkspace } from '../services/chat/portableWorkspace.js';
import { createExecutionScene } from '../shared/executionScene.js';

test('scene preload bounds I/O and rejects concurrent message or sync changes', async () => {
  const messages = Array.from({length: 12}, (_, i) => ({ id: `m${i}`, role: 'assistant', content: 'answer', metadata: { runId: `r${i}` } }));
  const state = { chats: [{ id: 'c', messages }] };
  let running = 0, peak = 0;
  const prepared = await preloadMobileScenes(state, '/captured', async (home, runId) => {
    assert.equal(home, '/captured'); running++; peak = Math.max(peak, running);
    await new Promise(resolve => setImmediate(resolve)); running--;
    return {runId, status:'completed'};
  });
  assert.equal(peak, 4);
  assert.equal(verifiedMobileScenes(state, prepared).size, 12);
  state.chats[0].messages[0].content = 'new';
  state.mobileWorkspaceSync = {records:[{kind:'message',id:'m1',versions:[{clock:{desktop:2},value:{scene:{runId:'r1'}}}]}]};
  const verified = verifiedMobileScenes(state, prepared);
  assert.equal(verified.size, 10);
  assert.equal(verified.has('r0'), false);
  assert.equal(verified.has('r1'), false);
});
test('a scene omitted due to a stale preload does not erase the newer synced scene', () => {
  const scene = {...createExecutionScene({runId:'run',chatId:'chat',query:'query'}),status:'completed'};
  const state={chats:[{id:'chat',messages:[{id:'reply',role:'assistant',metadata:{runId:'run'}}]}]};
  refreshPortableWorkspace(state,{scenes:new Map([['run',scene]])});
  const before=structuredClone(state.mobileWorkspaceSync.records.find(r=>r.kind==='message'));
  refreshPortableWorkspace(state);
  assert.deepEqual(state.mobileWorkspaceSync.records.find(r=>r.kind==='message'),before);
});

test('legacy local messages without timestamps survive import and deterministic re-export',async()=>{
 const {importMobileSnapshot,exportMobileSnapshot}=await import('./mobileSyncRoutes.js');
 const stamp='2026-01-01T00:00:00.000Z';
 const state={chats:[{id:'legacy',title:'old',createdAt:stamp,updatedAt:stamp,messages:[{id:'local',role:'user',content:'preserved'},{id:'system',role:'system',content:'hidden'}]}]};
 const incoming={version:1,chats:[{id:'legacy',title:'old',createdAt:stamp,updatedAt:stamp,messages:[{id:'new',role:'assistant',content:'remote',createdAt:stamp}]}]};
 importMobileSnapshot(state,incoming);const first=exportMobileSnapshot(state);importMobileSnapshot(state,incoming);
 assert.deepEqual(exportMobileSnapshot(state),first);assert.equal(state.chats[0].messages.length,3);
});

import { normalizeAssistantReplyForConversation, serializeMessageBlocks } from '../domain/message/messageBlocks.js';
import { exportMobileSnapshot } from '../services/remote/mobileSync.js';

test('delivery: desktop serialization and sync preserve patch whitespace, line endings and code literals',()=>{
  for(const newline of ['\n','\r\n']) for(const lang of ['diff','patch','DIFF']){
    const patch=['--- a.txt','+++ a.txt','@@ -1,2 +1,2 @@','-old','+new  ',' ',''].join(newline);
    const fence='```';
    const source=[fence+lang,patch+fence].join(newline);
    const result=normalizeAssistantReplyForConversation(source);
    assert.equal(result.blocks[0].text,patch);
    assert.equal(serializeMessageBlocks(result.blocks),result.content);
    const snapshot=exportMobileSnapshot({chats:[{id:'chat7',messages:[{id:'reply7',role:'assistant',content:result.content}]}]});
    const wire=JSON.parse(JSON.stringify(snapshot)).chats[0].messages[0].content;
    assert.equal(wire,fence+lang+'\n'+patch+fence);
    assert.equal(normalizeAssistantReplyForConversation(wire).content,wire);
  }
});


test('edge: patch context containing indented Markdown fences survives the desktop reader',async()=>{
  const {parseReplyDocument}=await import('../shared/replyDocument.js');
  const text="--- x.md\n+++ x.md\n@@ -1,4 +1,4 @@\n ```js\n-before\n+after\n   ````\n tail\n";
  const content=serializeMessageBlocks([{type:'code',language:'diff',text}]);
  assert.equal(parseReplyDocument(content)[0].text+'\n',text);
  assert.equal(normalizeAssistantReplyForConversation(content).content,content);
});

test('gate9: independent patch fences keep warnings, CRLF and adjacent patches separate',async()=>{
  const {parseReplyDocument}=await import('../shared/replyDocument.js');
  for (const marker of ['```','~~~']) {
    const body='--- one\r\n+++ one\r\n@@ -1 +1 @@\r\n-a\r\n+b  \r\n';
    const other='--- two\n+++ two\n@@ -1 +1 @@\n-a\n+c\n';
    const warning='Do not apply these together';
    const raw='  '+marker+'diff\r\n'+body+' '+marker+marker[0]+' \r\n'+warning+'\n'+marker+'patch\n'+other+marker;
    const {blocks,content}=normalizeAssistantReplyForConversation(raw);
    assert.deepEqual(blocks.map(b=>b.text),[body,warning,other]);
    const wire=exportMobileSnapshot({chats:[{id:'one',messages:[{id:'msg',role:'assistant',content}]}]}).chats[0].messages[0].content;
    assert.deepEqual(normalizeAssistantReplyForConversation(wire).blocks,blocks);
    assert.deepEqual(parseReplyDocument(raw).map(b=>b.type),['code','paragraph','code']);
  }
});

test('gate9: code-like context and a real longer closer are recognized independently',async()=>{
  const {parseReplyDocument}=await import('../shared/replyDocument.js');
  const body='--- x.md\n+++ x.md\n@@ -1,4 +1,4 @@\n ```js\n-a\n+b\n   ````\n \n';
  const raw='```diff\n'+body+' ````\ncheck';
  assert.deepEqual(normalizeAssistantReplyForConversation(raw).blocks.map(b=>b.text),[body,'check']);
  assert.deepEqual(parseReplyDocument(raw).map(b=>b.text),[body.slice(0,-1),'check']);
});

test('guard: MIME and annotated code fences cannot swallow the next patch',async()=>{
  const {parseReplyDocument}=await import('../shared/replyDocument.js');
  const {extractArtifacts}=await import('../domain/artifact/artifactService.js');
  const patch='--- x\n+++ x\n@@ -1 +1 @@\n-a\n+b\n';
  for(const info of ['text/plain', 'application/json', 'javascript title=sample']) {
    const raw='```'+info+'\nexample\n```\nwarning\n~~~diff\n'+patch+'~~~';
    const {content,blocks}=normalizeAssistantReplyForConversation(raw);
    assert.deepEqual(blocks.map(b=>b.text),['example','warning',patch]);
    assert.deepEqual(parseReplyDocument(raw).map(b=>b.type),['code','paragraph','code']);
    assert.deepEqual(extractArtifacts(content,{id:'one'}).map(a=>a.content),['example',patch]);
  }
});
