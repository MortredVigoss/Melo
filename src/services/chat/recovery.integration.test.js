import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, rm, readdir, readFile, symlink, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { recoverTaskRuns } from '../task/taskRunLifecycle.js';
import { beginChatRun } from './turnLedger.js';
import { latestPictures } from './conversationPictures.js';
import { imageFollowUpAttachments } from './imageTurnState.js';
import { loadState, updateStateAtomically } from '../../state/stateStore.js';

const child = promisify(execFile);
const request = {chatId:'chat',requestId:'batch',content:'生成两张海报',imageTask:{action:'generate',count:2}};
const first = `
  import {sendChatMessage} from './src/services/chat/sendChatMessage.js';
  let sent=0;
  globalThis.fetch=async (url,opts)=>{
    if (!String(url).startsWith('https://fixture.invalid/') || opts.method!=='POST') throw Error('Unexpected transport');
    if (++sent===2) process.exit(0); // no finalizer runs after the second dispatch
    return Response.json({model:'image',data:[{b64_json:process.env.TEST_PNG}]});
  };
  await sendChatMessage({...JSON.parse(process.env.TEST_REQUEST),skipBootstrap:true});
  throw Error('did not enter the second dispatch');
`;
const startup = `
  import {recoverTaskRuns} from './src/services/task/taskRunLifecycle.js';
  import {updateStateAtomically} from './src/state/stateStore.js';
  import {beginChatRun} from './src/services/chat/turnLedger.js';
  import {readExecutionScene} from './src/services/chat/executionScenes.js';
  import {createRequestContext} from './src/runtime/requestContext.js';
  const home=process.env.MELO_HOME;
  let posts=0;
  globalThis.fetch=async()=>{posts++;throw Error('Unexpected external request');};
  const state=await updateStateAtomically(async state=>{await recoverTaskRuns(state,home);},{home});
  const request=JSON.parse(process.env.TEST_REQUEST);
  let code;
  try { await beginChatRun(request,createRequestContext({...request,home})); }
  catch (e) {code=e.code;}
  const chat=state.chats.find(c=>c.id===request.chatId);
  const reply=chat.messages.find(m=>m.role==='assistant');
  const scene=await readExecutionScene(home,reply.metadata.runId,{message:reply});
  console.log(JSON.stringify({code,posts,status:state.chatRuns[0].status,completion:reply.metadata.completion,
    sceneIds:scene?.artifacts?.filter(a=>a.kind==='image').map(a=>a.id),
    saved:reply.metadata.imageDelivery.generated,attachments:reply.attachments.map(a=>a.id),content:reply.content}));
`;

test('crash between image jobs: a fresh process verifies bytes without resending and closes only once', {timeout:45000}, async t=>{
  const home=await mkdtemp(join(tmpdir(),'melo-recovery-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  // Exercise an owned project and recovery in the next process. Arbitrary
  // siblings inside the private data store must stay outside that grant.
  const workspace=join(home,'workspaces','project'), model='fixture-image', baseUrl='https://fixture.invalid/v1';
  await mkdir(workspace,{recursive:true});
  await mkdir(join(home,'desktop'));
  const source=await sharp({create:{width:128,height:128,channels:4,background:'#457377'}}).png().toBuffer();
  const env={PATH:process.env.PATH,HOME:home,TMPDIR:home,MELO_HOME:home,MELO_TEST_MODE:'1',
    MELO_DREAMING_ENABLED:'0',MELO_MOCK_RESPONSE:'fixture',MELO_CODEX_DISABLE_CLI_FALLBACK:'1',
    TEST_REQUEST:JSON.stringify(request),TEST_PNG:source.toString('base64')};
  await writeFile(join(home,'config.json'),JSON.stringify({authMode:'local',model,baseUrl,apiKey:'fixture',
    imageSettings:{engine:'openai-api',profileId:'fixture',model},
    llmProfiles:{fixture:{id:'fixture',name:'probe',authMode:'api-key',apiProtocol:'chat-completions',baseUrl,apiKey:'fixture',model}}}));
  await writeFile(join(home,'desktop/state.json'),JSON.stringify({chats:[{id:'chat',title:'probe',projectId:'project',messages:[]}],
    projects:[{id:'project',title:'probe',workspacePath:workspace}]}));
  const invoke=async program=>(await child(process.execPath,['--input-type=module','-e',program],{env,timeout:15000})).stdout;
  await invoke(first);
  const initial = await loadState({home});
  assert.equal(initial.chatRuns[0].status,'running');
  const directory=join(workspace,'generated');
  const [name]=await readdir(directory);
  const path=join(directory,name), bytes=await readFile(path);
  for (const variant of ['valid','replaced','symlink','missing']) {
    await updateStateAtomically(state=>{
      state.chatRuns=structuredClone(initial.chatRuns);
      state.chats=structuredClone(initial.chats);
    },{home});
    if (variant==='replaced') {
      const other=Buffer.from(bytes);
      other[other.length-1]^=1;
      await writeFile(path,other);
    } else if (variant==='symlink') {
      await unlink(path);
      await writeFile(join(home,'other.png'),bytes);
      await symlink(join(home,'other.png'),path);
    } else if (variant==='missing') await unlink(path);
    const recovered=JSON.parse((await invoke(startup)).trim().split('\n').at(-1));
    const again=JSON.parse((await invoke(startup)).trim().split('\n').at(-1));
    const n=variant==='valid'?1:0;
    assert.deepEqual(again,recovered,variant);
    assert.equal(recovered.status,'interrupted');
    assert.equal(recovered.code,'REQUEST_INTERRUPTED');
    assert.equal(recovered.posts,0);
    assert.equal(recovered.saved,n,variant);
    assert.equal(recovered.completion.completedSteps,n);
    assert.equal(recovered.attachments.length,n);
    assert.deepEqual(recovered.completion.evidenceIds,recovered.attachments);
    assert.deepEqual(recovered.sceneIds,recovered.attachments);
    assert.ok(recovered.content.includes(n+'/2'),variant);
    // The next edit must use the verified output even if the process died
    // before its scene was saved. An older upload is never a substitute.
    const chat=(await loadState({home})).chats.find(c=>c.id===request.chatId);
    const persisted=chat.messages.find(m=>m.role==='assistant').attachments;
    assert.ok(persisted.every(item=>!('bytes' in item) && !item.url?.startsWith('data:')));
    chat.messages.unshift({id:'older',role:'user',attachments:[
      {id:'wrong-source',kind:'image',url:'data:image/png;base64,'+source.toString('base64')},
    ]});
    const follow=()=>imageFollowUpAttachments({chat,home,attachments:[],imageTask:{action:'edit'}});
    const tool=()=>latestPictures({chat,home});
    if (variant==='valid') {
      for (const read of [follow,tool]) {
        const pictures=await read();
        assert.deepEqual(pictures.map(item=>item.id),recovered.attachments);
        assert.match(pictures[0].url,/^data:image\/png;base64,/);
        assert.deepEqual(Buffer.from(pictures[0].url.split(',')[1],'base64'),bytes);
      }
      await assert.rejects(latestPictures({home,chat:{...chat,projectId:'other'}}),{code:'IMAGE_RECOVERY_UNVERIFIED'});
      const changed=Buffer.from(bytes);
      changed[changed.length-1]^=1;
      await writeFile(path,changed);
    }
    await assert.rejects(follow,{code:'IMAGE_RECOVERY_UNVERIFIED'});
    await assert.rejects(tool,{code:'IMAGE_RECOVERY_UNVERIFIED'});
  }
});

test('ambiguous saved runs and duplicate replies cannot authorize a replay',async t=>{
  const home=await mkdtemp(join(tmpdir(),'melo-identity-recovery-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  await updateStateAtomically(s=>{s.chats=[{id:'chat',title:'test',messages:[]}];},{home});
  const ctx={home,chatId:'chat',requestId:'batch',runId:'run',startedAt:new Date().toISOString()};
  await beginChatRun(request,ctx);
  await assert.rejects(beginChatRun({...request,requestId:'new'}, {...ctx,requestId:'new'}),{code:'REQUEST_ID_CONFLICT'});
  await updateStateAtomically(s=>{
    Object.assign(s.chatRuns[0],{status:'completed',assistantMessageId:'answer'});
    s.chatRuns.push({...s.chatRuns[0],runId:'other'});
  },{home});
  await assert.rejects(beginChatRun(request,ctx),{code:'REQUEST_ID_CONFLICT'});
  await updateStateAtomically(s=>{
    s.chatRuns=s.chatRuns.slice(0,1);
    s.chats[0].messages=['a','b'].map(content=>({id:'answer',role:'assistant',content}));
  },{home});
  await assert.rejects(beginChatRun(request,ctx),{code:'REPLY_UNAVAILABLE'});
});

test('same run id on unrelated tasks cannot promote a stale receipt',async()=>{
  const execution={status:'running',runId:'r',chatId:'c',requestId:'q'};
  const state={tasks:['a','b'].map(id=>({id,status:'running',execution:{...execution}})),
    chats:[{id:'c',messages:[{id:'m',role:'assistant',metadata:{runId:'r',turnRequestId:'q',completion:{outcome:'completed'}}}]}],
    chatRuns:[{...execution,status:'completed',assistantMessageId:'m'}]};
  await recoverTaskRuns(state);
  assert.deepEqual(state.tasks.map(t=>t.status),['blocked','blocked']);
  await recoverTaskRuns(state);
  assert.ok(state.tasks.every(t=>t.runHistory.length===1));
});
