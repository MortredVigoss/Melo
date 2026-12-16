import test from 'node:test';
import assert from 'node:assert/strict';
import { exportMobileSnapshot, importMobileSnapshot } from '../src/http/mobileSyncRoutes.js';
const date = '2026-10-06T12:00:00.000Z';
function state() { return { chats: [{id:'desktop',title:'Desktop',createdAt:date,updatedAt:date,projectId:'private-project',messages:[{id:'m1',role:'user',content:'hello',createdAt:date,attachments:[{path:'/private'}],toolResults:[{private:true}]}]}] }; }
test('desktop exports text without attachment paths, project bindings or external-channel chats', () => {
 const source=state(); source.chats.push({...source.chats[0],id:'external',externalThreadKey:'private-channel'});
 const out=exportMobileSnapshot(source);
 assert.equal(out.chats.length,1); assert.ok(!JSON.stringify(out).includes('private'));
});
test('mobile import preserves desktop-only metadata and retry is idempotent', () => {
 const source=state(); const remote=exportMobileSnapshot(source);
 remote.chats[0].messages.push({id:'m2',role:'assistant',content:'reply',createdAt:date});
 importMobileSnapshot(source,remote); importMobileSnapshot(source,remote);
 assert.equal(source.chats[0].projectId,'private-project');
 assert.equal(source.chats[0].messages.length,2);
 assert.equal(source.chats[0].messages[0].attachments[0].path,'/private');
});
test('new phone conversation keeps IDs and can be exported unchanged', () => {
 const source=state(); const remote=exportMobileSnapshot(state()); remote.chats[0].id='phone';
 importMobileSnapshot(source,remote);
 assert.equal(source.chats.length,2);
 assert.equal(source.chats.find(chat=>chat.id==='phone').source,'iphone');
 assert.deepEqual(exportMobileSnapshot(source).chats.find(chat=>chat.id==='phone'),remote.chats[0]);
});

test('one oversized local record does not block other chats or escape via a v1 projection', async()=>{
  const {refreshPortableWorkspace,applyPortableWorkspace,pendingKnowledgeRecords}=await import('../src/services/chat/portableWorkspace.js');
  const {mergeWorkspaces,putWorkspace}=await import('./workspaceProtocol.js');
  const source=state();
  source.mobileWorkspaceDevice='desktop';
  source.artifacts=[{id:'held',title:'Guide',content:'🧪'.repeat(100000)}, {id:'other',title:'B',content:'unrelated'}];
  const original=structuredClone(refreshPortableWorkspace(source));
  const prior=original.records.find(row=>row.id==='held');
  assert.equal(prior.versions[0].value.content.length,200000);
  source.artifacts[0].content+='x';
  const projected=refreshPortableWorkspace(source);
  assert.deepEqual(projected.records.find(row=>row.id==='held'),prior);
  assert.ok(projected.records.some(row=>row.kind==='conversation' && row.id==='desktop'));
  assert.ok(projected.records.some(row=>row.id==='other'));
  assert.deepEqual(pendingKnowledgeRecords(source),[{id:'held',name:'Guide'}]);
  const restarted=JSON.parse(JSON.stringify(source));
  const remote=structuredClone(original);
  putWorkspace(remote,'knowledge','held',{title:'Guide',content:'concurrent'},'phone');
  applyPortableWorkspace(restarted,mergeWorkspaces(projected,remote));
  assert.equal(restarted.artifacts[0].content.length,200001);
  restarted.artifacts[0].content='local short edit';
  const resumed=refreshPortableWorkspace(restarted).records.find(row=>row.id==='held');
  assert.deepEqual(resumed.versions.map(v=>v.value.content).sort(),['concurrent','local short edit']);
  assert.deepEqual(pendingKnowledgeRecords(restarted),[]);
});

test('unsynced large knowledge deletion sends a small tombstone; echo and local undo preserve original text',async()=>{
  const {refreshPortableWorkspace,applyPortableWorkspace,pendingKnowledgeRecords}=await import('../src/services/chat/portableWorkspace.js');
  const source=state(),content='x'.repeat(200001);
  source.artifacts=[{id:'held',title:'Guide',content}];
  const first=refreshPortableWorkspace(source);
  assert.equal(first.records.some(row=>row.id==='held'),false);
  assert.ok(first.records.some(row=>row.kind==='conversation'));
  source.artifacts[0].deletedAt=date;
  const deletion=refreshPortableWorkspace(source);
  const value=deletion.records.find(row=>row.id==='held').versions[0].value;
  assert.equal(value.deleted,true);
  assert.equal(value.content,'');
  applyPortableWorkspace(source,deletion);
  assert.equal(source.artifacts[0].content,content);
  delete source.artifacts[0].deletedAt;
  refreshPortableWorkspace(source);
  applyPortableWorkspace(source,deletion);
  assert.equal(source.artifacts[0].content,content);
  assert.equal(source.artifacts[0].deletedAt,undefined);
  assert.equal(pendingKnowledgeRecords(source).length,1);
});

test('desktop sync route persists pending oversized knowledge while GET and POST transfer other chats',async t=>{
  const {mkdtemp,rm}=await import('node:fs/promises');
  const {join}=await import('node:path');
  const {tmpdir}=await import('node:os');
  const {Readable}=await import('node:stream');
  const {updateStateAtomically,loadState}=await import('../src/state/stateStore.js');
  const {invalidateThreadCheckpointCache}=await import('../src/memory/checkpointer.js');
  const {createRequestContext}=await import('../src/runtime/requestContext.js');
  const {runWithRequestContext}=await import('../src/runtime/requestScope.js');
  const {getDesktopBootstrap}=await import('../src/services/desktop/bootstrap.js');
  const home=await mkdtemp(join(tmpdir(),'melo-sync-long-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const token='fixture-long-note-'.repeat(3);
  const old=process.env.MELO_SYNC_TOKEN;
  process.env.MELO_SYNC_TOKEN=token;
  let route;
  try {
    route=(await import('../src/http/mobileSyncRoutes.js?long-note')).handleMobileSyncRoute;
  } finally {
    if(old===undefined)delete process.env.MELO_SYNC_TOKEN;else process.env.MELO_SYNC_TOKEN=old;
  }
  const transfer=async payload=>{
    const request=Readable.from(payload?[Buffer.from(JSON.stringify(payload))]:[]);
    request.method=payload?'POST':'GET';
    request.headers={authorization:'Bearer '+token};
    let body;
    const response={writeHead(status){assert.equal(status,200);},end(raw){body=JSON.parse(raw);}};
    assert.equal(await route(request,response,new URL('http://localhost/api/mobile-sync')),true);
    return body;
  };
  await runWithRequestContext(createRequestContext({home}),async()=>{
    await updateStateAtomically(s=>{
      s.chats=state().chats;
      s.chats[0].projectId=null;
      s.artifacts=[{id:'note',kind:'note',title:'Long',content:'x'.repeat(200001)}];
    },{home});
    const first=await transfer();
    assert.ok(first.chats.some(chat=>chat.id==='desktop'));
    assert.ok(!first.workspace.records.some(r=>r.id==='note'));
    const phone={version:1,chats:[{id:'phone',title:'Other',messages:[],createdAt:date,updatedAt:date}]};
    const next=await transfer(phone);
    assert.equal(next.chats.length,2);
    invalidateThreadCheckpointCache(null,{threadsDir:join(home,'desktop/threads')});
    const saved=await loadState({home});
    assert.ok(saved.mobileKnowledgeSyncHolds['knowledge:note']);
    assert.equal(saved.artifacts[0].content.length,200001);
    assert.deepEqual((await getDesktopBootstrap()).syncPendingKnowledge,[{id:'note',name:'Long'}]);
  });
});
