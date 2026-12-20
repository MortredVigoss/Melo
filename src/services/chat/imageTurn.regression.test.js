import { removeTraceFixtureHome } from '../../testSupport/traceFixtureHome.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { createRequestContext } from '../../runtime/requestContext.js';
import { runWithRequestContext } from '../../runtime/requestScope.js';
import { sendChatMessage } from './sendChatMessage.js';
import { drainPostTurnTasks } from '../../runtime/postTurnTasks.js';
import { loadState } from '../../state/stateStore.js';
import { readExecutionScene, saveExecutionScene, selectSceneImage } from './executionScenes.js';
import { imageFollowUpAttachments, restoreImageRetry } from './imageTurnState.js';

const png = color => sharp({create:{width:512,height:512,channels:4,background:color}}).png().toBuffer();
const red = await png('#ff0000'), blue = await png('#0000ff');
const dataUrl = bytes => `data:image/png;base64,${bytes.toString('base64')}`;
async function fixture(t, respond = () => ({bytes:blue}), budgetEnv = {}) {
  const home = await mkdtemp(join(tmpdir(),'melo-image-turn-'));
  const workspace = join(home,'workspace');
  await mkdir(join(home,'desktop'),{recursive:true});
  await mkdir(workspace);
  const requests = [];
  const server = createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req) chunks.push(chunk);
    const raw=Buffer.concat(chunks), type=req.headers['content-type'];
    let input;
    if(type?.startsWith('multipart/')) {
      const form=await new Response(raw,{headers:{'content-type':type}}).formData();
      input={prompt:form.get('prompt'),images:await Promise.all(form.getAll('image[]').map(async file=>Buffer.from(await file.arrayBuffer())))};
    } else input=JSON.parse(raw.toString());
    requests.push({url:req.url,...input});
    const result=await respond(requests.length,input);
    if(res.destroyed)return;
    res.setHeader('content-type','application/json');
    res.statusCode=result.status || 200;
    res.end(JSON.stringify(result.status ? {error:'fixture failure'} : {model:'fixture-image',data:[{b64_json:result.bytes.toString('base64')}]}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{await drainPostTurnTasks(home);server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await removeTraceFixtureHome(home);});
  const baseUrl=`http://127.0.0.1:${server.address().port}/v1`;
  await writeFile(join(home,'config.json'),JSON.stringify({authMode:'local',model:'fixture-vision',baseUrl,apiKey:'fixture',
    imageSettings:{engine:'openai-api',profileId:'fixture',model:'fixture-image'},
    llmProfiles:{fixture:{id:'fixture',name:'Fixture',authMode:'api-key',apiProtocol:'chat-completions',baseUrl,apiKey:'fixture',model:'fixture-image'}},
  }));
  await writeFile(join(home,'desktop/state.json'),JSON.stringify({chats:[{id:'chat',title:'Audit',projectId:'project',messages:[]}],projects:[{id:'project',title:'Audit',workspacePath:workspace}]}));
  const env={...budgetEnv,MELO_TEST_MODE:'1',MELO_DREAMING_ENABLED:'0',MELO_MOCK_RESPONSE:'fixture reply',MELO_AUTH_MODE:'local',MELO_BASE_URL:baseUrl,OPENAI_BASE_URL:baseUrl,MELO_API_KEY:'fixture',OPENAI_API_KEY:'fixture',MELO_MODEL:'fixture-vision'};
  const context=(requestId,signal)=>createRequestContext({home,chatId:'chat',requestId,signal,env});
  const scope=context('read');
  const state=()=>runWithRequestContext(scope,()=>loadState({home}));
  const scene=runId=>runWithRequestContext(scope,()=>readExecutionScene(home,runId));
  const send=(requestId,options={})=>sendChatMessage({chatId:'chat',requestId,content:'生成一张海报',imageTask:{action:'generate'},skipBootstrap:true,...options,context:context(requestId,options.signal)});
  return {home,workspace,requests,context,scope,state,scene,send};
}

test('follow-up edit uses the last generated result, including text-only generation', async t=>{
  const f=await fixture(t);
  await f.send('first',{content:'把图片换背景',imageTask:{action:'edit'},attachments:[{id:'original',kind:'image',url:dataUrl(red)}]});
  await f.send('second',{content:'把刚才的图片换背景，改成白色背景',imageTask:null});
  assert.equal(f.requests.length,2);
  assert.ok(f.requests[1].images[0].equals(blue),'second edit must use the generated blue image, not red upload');
  await f.send('third',{imageTask:null});
  assert.equal(f.requests[2].url,'/v1/images/generations','new generation must not inherit an old reference');
  await f.send('fourth',{content:'把刚才的图片换背景',imageTask:null});
  assert.equal(f.requests.length,4,'a text-only generation must also be editable');
  assert.ok(f.requests[3].images[0].equals(blue));
});

test('selected candidate is the editing source; expired presentation URLs are not the identity', async t=>{
  const f=await fixture(t,n=>({bytes:n===1?red:blue}));
  const first=await f.send('first',{imageTask:{action:'generate',count:1}});
  const scene=await f.scene(first.runId);
  const path=join(f.workspace,'generated','candidate.png');await writeFile(path,blue);
  scene.artifacts.push({...scene.artifacts[0],id:'candidate',path,url:'http://127.0.0.1/expired.png'});
  selectSceneImage(scene,'candidate');
  await runWithRequestContext(f.scope,()=>saveExecutionScene(f.home,scene));
  await f.send('second',{content:'把刚才的图片换背景',imageTask:null});
  assert.ok(f.requests[1].images[0].equals(blue));
});

test('new upload wins; an unrelated turn does not inherit generated images', async t=>{
  const f=await fixture(t);
  await f.send('first');
  await f.send('second',{content:'把这张图片换背景',imageTask:{action:'edit'},attachments:[{id:'new',kind:'image',url:dataUrl(red)}]});
  assert.ok(f.requests[1].images[0].equals(red));
  await f.send('third',{content:'你好',imageTask:null});
  const state=await f.state();
  assert.equal(state.chats[0].messages.find(m=>m.role==='user'&&m.content==='你好').attachments.length,0);
});

test('cancelling inspection keeps the delivered image and cancellation state in chat', async t=>{
  const f=await fixture(t), controller=new AbortController();
  let finish;
  const finished=new Promise(resolve=>{finish=resolve;});
  let snapshotAtDelivery;
  await assert.rejects(f.send('cancel',{imageTask:{action:'generate',count:2,inspect:true},signal:controller.signal,
    onDelta:async()=>{snapshotAtDelivery=await f.state();},
    sseEmitter:(kind,event)=>{
      if(kind==='execution_event'&&event.messageId==='stage.imageCheck'&&event.status==='running')controller.abort();
      if(kind==='execution_scene'&&event.scene.status==='cancelled')finish(event.scene);
    },
  }),{name:'AbortError'});
  const scene=await finished;
  const stored=await f.state();
  const assistant=stored.chats[0].messages.filter(m=>m.role==='assistant');
  assert.equal(snapshotAtDelivery.chats[0].messages.filter(m=>m.role==='assistant').length,1,'save before display');
  assert.equal(assistant.length,1);
  assert.match(assistant[0].content,/1\/2/);
  assert.match(assistant[0].content,/取消|停止/);
  assert.equal(scene.messageId,assistant[0].id);
  assert.equal(assistant[0].metadata.completion?.outcome,'cancelled');
  assert.equal(assistant[0].metadata.completion?.completedSteps,1);
  assert.equal(stored.chatRuns.find(r=>r.requestId==='cancel').status,'cancelled');
  assert.equal(f.requests.length,1);
  await assert.rejects(f.send('cancel',{imageTask:{action:'generate',count:2,inspect:true}}),{code:'REQUEST_INTERRUPTED'});
  assert.equal(f.requests.length,1,'retry of same request cannot regenerate');
});

test('missing-image retry restores full original text and inferred task, ignoring shortened UI summary', async t=>{
  // A definitive refusal permits a manual retry. Ambiguous 5xx is tested separately.
  const f=await fixture(t,n=>n===2?{status:422}:{bytes:blue});
  const content='生成两张海报。'+'保持柔和光线和清晰布局。'.repeat(370)+'最终必须写出 TAIL-KEEP。';
  const first=await f.send('first',{content,imageTask:null});
  const scene=await f.scene(first.runId);
  assert.ok(scene.query.length<content.length);
  await f.send('retry',{content:scene.query,imageTask:{action:'generate',count:1,retryOf:first.runId}});
  assert.equal(f.requests.length,3);
  assert.match(f.requests[2].prompt,/TAIL-KEEP/);
  const state=await f.state();
  assert.equal(state.chats[0].messages.filter(m=>m.role==='user').at(-1).content,content);
  assert.equal(state.chats[0].messages[0].metadata.imageTask.count,2);
});

test('a missing selected artifact fails clearly instead of editing the old upload', async t=>{
  const f=await fixture(t);
  const first=await f.send('first',{content:'把图片换背景',imageTask:{action:'edit'},attachments:[{id:'original',kind:'image',url:dataUrl(red)}]});
  const scene=await f.scene(first.runId);
  await rm(scene.artifacts[0].path);
  await assert.rejects(f.send('second',{content:'把刚才的图片换背景',imageTask:null}),/不会退回更早的原图/);
  assert.equal(f.requests.length,1);
});

test('an artifact in another chat cannot be inherited through a forged run reference', async t=>{
  const f=await fixture(t);
  const first=await f.send('first');
  const state=await f.state();
  const assistant=state.chats[0].messages.find(m=>m.role==='assistant');
  const attachments=await runWithRequestContext(f.scope,()=>imageFollowUpAttachments({chat:{id:'other',messages:[assistant]},home:f.home,content:'把刚才的图片换背景',attachments:[],imageTask:null}));
  assert.deepEqual(attachments,[]);
  assert.ok(first.runId);
});

test('retry preserves source references, mask and inspection instead of caller overrides', ()=>{
  const original={action:'edit',count:3,inspect:true,mask:'original-mask',references:[{attachmentId:'source',role:'subject'}]};
  const attachment={id:'source',kind:'image',url:dataUrl(red)};
  const result=restoreImageRetry({messages:[{role:'user',content:'完整原请求',attachments:[attachment],metadata:{runId:'first',imageTask:original}}]},
    {action:'generate',count:1,retryOf:'first',inspect:false,references:[]});
  assert.equal(result.content,'完整原请求');
  assert.deepEqual(result.attachments,[attachment]);
  assert.deepEqual(result.imageTask,{...original,count:1,retryOf:'first'});
});

test('stopping between images without inspection saves one reply without retrying remaining outputs', async t=>{
  const f=await fixture(t), controller=new AbortController();
  let finish;const finished=new Promise(resolve=>{finish=resolve;});
  await assert.rejects(f.send('stop',{imageTask:{action:'generate',count:3},signal:controller.signal,
    onDelta:()=>controller.abort(),
    sseEmitter:(kind,event)=>{if(kind==='execution_scene'&&event.scene.status==='cancelled')finish();},
  }),{name:'AbortError'});
  await finished;
  const state=await f.state();
  const replies=state.chats[0].messages.filter(m=>m.role==='assistant');
  assert.equal(replies.length,1);assert.match(replies[0].content,/1\/3/);
  assert.equal(f.requests.length,1);
});

for (const [generated,expected] of [[0,'failed'],[1,'partial'],[2,'completed']]) {
  test('persisted image receipt and same-request replay reflect '+generated+' of 2 saved outputs',async t=>{
    const f=await fixture(t,n=>n<=generated?{bytes:blue}:{status:400});
    const options={content:'生成两张海报',imageTask:{action:'generate',count:2}};
    const result=await f.send('count',options);
    assert.equal(result.outcome,expected);
    assert.equal(result.messageSaved,true);
    const saved=(await f.state()).chats[0].messages.find(row=>row.id===result.assistantMessage.id);
    assert.equal(saved.metadata.completion.completedSteps,generated);
    if(generated) assert.equal(saved.metadata.imageDelivery.status,expected);
    const replay=await f.send('count',options);
    assert.equal(replay.outcome,expected);
    assert.equal(replay.replayed,true);
    assert.equal(f.requests.length,2,'replay must not dispatch again');
  });
}

test('revocation while generating stops the next image and preserves the first receipt on replay',async t=>{
  const {beginSupplements,addSupplement,endSupplements}=await import('./supplements.js');
  let revoked;
  const f=await fixture(t,n=>{
    if(n===1) revoked=addSupplement('chat','不要再使用工具',{home:f.home,requestId:'revoke',supplementId:'stop'});
    return {bytes:blue};
  });
  const options={content:'生成两张海报',imageTask:{action:'generate',count:2}};
  const run=beginSupplements('chat',f.context('revoke'),options.content);
  t.after(()=>endSupplements('chat',run));
  const result=await f.send('revoke',options);
  assert.ok(revoked);
  assert.equal(f.requests.length,1);
  assert.equal(result.outcome,'partial');
  const saved=(await f.state()).chats[0].messages.find(row=>row.id===result.assistantMessage.id);
  assert.equal(saved.metadata.completion.completedSteps,1);
  assert.equal(saved.metadata.completion.evidenceIds.length,1);
  assert.equal(saved.metadata.completion.reason,'IMAGE_PERMISSION_REVOKED');
  assert.equal((await f.send('revoke',options)).outcome,'partial');
  assert.equal(f.requests.length,1);
});

for (const [label,change,when,count,reason] of [
  ['regroup','改成合并处理',1,1,'IMAGE_PLAN_CHANGED'],
  ['selection','edit only the first photo',2,2,'IMAGE_PLAN_CHANGED'],
  ['same','仍然分别处理',1,3,'IMAGE_SAVED'],
  ['stop','不要再用任何工具',2,2,'IMAGE_PERMISSION_REVOKED'],
  ['before','把这些照片合为一张',0,0,'IMAGE_PLAN_CHANGED'],
]) test('image plan while waiting: '+label,async t=>{
  const {beginSupplements,addSupplement,endSupplements}=await import('./supplements.js');
  const inputs=[red,blue,await png('#00ff00')];
  const options={content:'逐张调亮这些照片',imageTask:null,
    attachments:inputs.map((bytes,i)=>({id:'photo'+i,kind:'image',url:dataUrl(bytes)}))};
  const amend=()=>addSupplement('chat',change,{home:f.home,requestId:label,supplementId:'note'});
  let receipt;
  const f=await fixture(t,n=>{
    if(n===when) receipt=amend();
    return {bytes:blue};
  });
  const run=beginSupplements('chat',f.context(label),options.content);
  t.after(()=>endSupplements('chat',run));
  if(!when) receipt=amend();
  const result=await f.send(label,options);
  assert.ok(receipt);
  assert.equal(f.requests.length,count);
  f.requests.forEach((r,i)=>assert.ok(r.images.length===1 && r.images[0].equals(inputs[i])));
  const saved=(await f.state()).chats[0].messages.find(m=>m.id===result.assistantMessage.id);
  assert.equal(saved.metadata.completion.reason,reason);
  assert.equal(saved.metadata.completion.completedSteps,count);
  assert.equal((await f.send(label,options)).replayed,true);
  if(count<inputs.length) {
    await assert.rejects(f.send('retry-'+label,{content:options.content,imageTask:{action:'edit',count:3-count,retryOf:result.runId}}),
      {code:'IMAGE_PLAN_CLOSED'});
  }
  assert.equal(f.requests.length,count);
});

test('a separate edit retry claims only definitively rejected inputs once, ignoring client replacements',async t=>{
  const f=await fixture(t,n=>n===2?{status:422}:{bytes:blue});
  const originals=[red,blue,await png('#00ff00')];
  const original=await f.send('three',{content:'分别调亮照片',imageTask:null,
    attachments:originals.map((bytes,i)=>({id:'input'+i,kind:'image',url:dataUrl(bytes)}))});
  assert.equal(f.requests.length,3);
  const retry={content:'retry',imageTask:{action:'edit',count:1,retryOf:original.runId},
    attachments:[{id:'input1',kind:'image',url:dataUrl(red)}]};
  const result=await f.send('retry-one',retry);
  assert.equal(result.outcome,'completed');
  assert.equal(f.requests.length,4);
  assert.ok(f.requests[3].images.length===1 && f.requests[3].images[0].equals(blue));
  assert.equal((await f.send('retry-one',retry)).replayed,true);
  await assert.rejects(f.send('retry-again',retry),{code:'IMAGE_PLAN_CLOSED'});
  assert.equal(f.requests.length,4);
});

test('a lost provider result is not a definitive refusal and a new ID cannot retry it',async t=>{
  const f=await fixture(t,()=>({status:500}));
  const first=await f.send('uncertain');
  await assert.rejects(f.send('new',{imageTask:{action:'generate',count:1,retryOf:first.runId}}),
    {code:'IMAGE_PLAN_CLOSED'});
  assert.equal(f.requests.length,1);
});

test('delegates cannot adopt an unbound image change, and sealing notices a late network denial',async t=>{
  const {beginSupplements,bindImagePlan,addSupplement,sealSupplements,endSupplements}=await import('./supplements.js');
  for (const [chat,change,reason] of [
    ['delegate','改成合并','IMAGE_PLAN_CHANGED'],
    ['finalizing','不要联网','IMAGE_PERMISSION_REVOKED'],
  ]) {
    const run=beginSupplements(chat);
    t.after(()=>endSupplements(chat,run));
    bindImagePlan(chat,{});
    assert.ok(addSupplement(chat,change));
    assert.equal(sealSupplements(chat,{}).imageStop,reason);
    if (chat==='delegate') assert.equal(run.restrictions.imageAnalysisOnly,true);
  }
});

test('scene API projects only unclaimed, verified image retries and never persists the grant',async t=>{
  const {handleExecutionRoutes}=await import('../../http/executionRoutes.js');
  const f=await fixture(t,n=>n===2?{status:422}:n===4?{status:500}:{bytes:blue});
  const first=await f.send('batch',{content:'逐张调亮这些照片',imageTask:null,
    attachments:[red,blue].map((bytes,i)=>({id:'source'+i,kind:'image',url:dataUrl(bytes)}))});
  async function sceneFor(runId) {
    let payload;
    await runWithRequestContext(f.scope,()=>handleExecutionRoutes({method:'GET'},
      {writeHead(code){assert.equal(code,200)},end(data){payload=JSON.parse(data)}},
      new URL('http://localhost/api/chat/scenes?chatId=chat&runId='+runId),f.home));
    return payload.scenes[0];
  }
  const before=await sceneFor(first.runId);
  assert.equal(before.imageTask.count,2);
  assert.equal(before.imageRetryCount,1);
  assert.equal((await f.scene(first.runId)).imageRetryCount,undefined);
  await f.send('fill',{imageTask:{action:'edit',count:1,retryOf:first.runId}});
  const claimed=await sceneFor(first.runId);
  assert.equal(claimed.imageRetryCount,0);
  assert.equal(claimed.imageRetryClaimed,true);
  const unknown=await f.send('unknown');
  assert.equal((await sceneFor(unknown.runId)).imageRetryCount,0);
  assert.equal(f.requests.length,4);
});

for (const [label,note,stop] of [
  ['halt','请停止生成图片',true],['hold','暂停出图',true],
  ['pause','Please pause image generation.',true],['gerund','Stop generating images!',true],
  ['negative','别停止生成图片',false],['negated',"Don't stop generating images.",false],
  ['quote','标题是“暂停生成图片”',false],['music','Please pause the music.',false],
]) test('image stop directive: '+label,async t=>{
  const {beginSupplements,addSupplement,endSupplements}=await import('./supplements.js');
  const f=await fixture(t,n=>{
    if(n===1)assert.ok(addSupplement('chat',note,{home:f.home,requestId:label,supplementId:'note'}));
    return {bytes:blue};
  });
  const options={content:'生成两张海报',imageTask:{action:'generate',count:2}};
  const run=beginSupplements('chat',f.context(label),options.content);
  t.after(()=>endSupplements('chat',run));
  const receipt=await f.send(label,options);
  assert.equal(f.requests.length,stop?1:2);
  assert.equal(receipt.assistantMessage.metadata.completion.reason,stop?'IMAGE_PERMISSION_REVOKED':'IMAGE_SAVED');
});

test('image plans reject truncated and malformed batches before dispatch, never skip a missing input',async t=>{
  const f=await fixture(t,undefined,{MELO_CONTEXT_BUDGET_TOKENS:'65536'});
  const all=Array.from({length:9},(_,i)=>({id:'photo'+i,kind:'image',url:dataUrl(i%2?blue:red)}));
  const send=(id,attachments)=>f.send(id,{content:'逐张调整这些照片的亮度',imageTask:null,attachments});
  const low=await fixture(t,undefined,{MELO_CONTEXT_BUDGET_TOKENS:'4096'});
  const blocked=await low.send('limited',{content:'逐张调整这些照片的亮度',imageTask:null,attachments:all.slice(0,8)});
  assert.notEqual(blocked.outcome,'completed');
  assert.equal(low.requests.length,0);
  for(const [id,attachments] of [
    ['overflow',all],['gap',[all[0],{...all[1],url:''},all[2]]],
    ['mixed',[{id:'other',kind:'link',url:'data:application/pdf;base64,YQ=='},...all.slice(0,8)]],
  ]) {
    await assert.rejects(send(id,attachments),{code:'IMAGE_INPUTS_INCOMPLETE'});
    assert.equal(f.requests.length,0);
  }
  const ok=await send('fits',all.slice(0,8));
  assert.equal(f.requests.length,8,ok.assistantMessage?.content?.slice(0,220));
  assert.equal(ok.assistantMessage.metadata.completion.completedSteps,8);
});

test('an initial image ordinal selects one input without becoming a paid output count', async t=>{
  const f=await fixture(t);
  const originals=[blue,red,await png('#00ff00')];
  const attachments=originals.map((bytes,i)=>({id:'upload'+i,kind:'image',url:dataUrl(bytes)}));
  for(const [id,content] of [['past','只调亮第五张照片'],['unknown','请编辑第2或第3张照片']]) {
    await assert.rejects(f.send(id,{content,attachments,imageTask:null}),{code:'IMAGE_SELECTION_UNRESOLVED'});
    assert.equal(f.requests.length,0);
  }
  const options={content:'只调亮第二张照片',attachments,imageTask:null};
  const result=await f.send('one',options);
  assert.equal(result.assistantMessage.metadata.completion.completedSteps,1);
  assert.equal((await f.send('one',options)).replayed,true);
  assert.equal(f.requests.length,1);
  assert.ok(f.requests[0].images.length===1 && f.requests[0].images[0].equals(red));
});

test('restating the initial selection uses original positions, narrowing it stops the old plan', async t=>{
  const {beginSupplements,addSupplement,endSupplements}=await import('./supplements.js');
  for(const [id,change,count] of [['restated','仍然只处理第一张和第三张照片',2],['narrowed','只处理第一张照片',1]]) {
    const f=await fixture(t,n=>{
      if(n===1) assert.ok(addSupplement('chat',change,{home:f.home,requestId:id,supplementId:'note'}));
      return {bytes:blue};
    });
    const content='只逐张调亮第一张和第三张照片';
    const run=beginSupplements('chat',f.context(id),content);
    t.after(()=>endSupplements('chat',run));
    const originals=[blue,await png('#00ff00'),red];
    const attachments=originals.map((bytes,i)=>({id:'upload'+i,kind:'image',url:dataUrl(bytes)}));
    const result=await f.send(id,{content,imageTask:null,attachments});
    assert.equal(f.requests.length,count);
    f.requests.forEach((r,i)=>assert.ok(r.images.length===1 && r.images[0].equals(originals[i*2])));
    assert.equal(result.assistantMessage.metadata.completion.reason,count===1?'IMAGE_PLAN_CHANGED':'IMAGE_SAVED');
  }
});

test('retrying a selected subset cannot reapply ordinals to the smaller set of pending inputs',async t=>{
  const f=await fixture(t,n=>n===2?{status:422}:{bytes:blue});
  const originals=[red,await png('#00ff00'),blue];
  const attachments=originals.map((bytes,i)=>({id:'input'+i,kind:'image',url:dataUrl(bytes)}));
  const initial=await f.send('selected',{content:'请逐张调亮第1、3张图片',imageTask:null,attachments});
  assert.equal(f.requests.length,2);
  await f.send('retry-subset',{content:'retry',imageTask:{action:'edit',count:1,retryOf:initial.runId}});
  assert.equal(f.requests.length,3);
  [red,blue,blue].forEach((bytes,i)=>assert.ok(f.requests[i].images.length===1 && f.requests[i].images[0].equals(bytes)));
});

test('selection from recent uploads cannot renumber a previously restricted set',async t=>{
  const f=await fixture(t);
  const {updateStateAtomically}=await import('../../state/stateStore.js');
  const attachments=[red,blue].map((bytes,i)=>({id:i?'c':'a',kind:'image',url:dataUrl(bytes)}));
  await runWithRequestContext(f.scope,()=>updateStateAtomically(state=>{
    state.chats[0].messages.push({id:'source',role:'user',content:'只分析第一张和第三张照片',attachments,
      metadata:{imageSelection:{order:['a','b','c'],ids:['a','c']}}});
  },{home:f.home}));
  await assert.rejects(f.send('other',{content:'只调亮第二张照片',imageTask:{action:'edit'}}),{code:'IMAGE_SELECTION_UNRESOLVED'});
  assert.equal(f.requests.length,0);
  await f.send('allowed',{content:'只调亮第三张照片',imageTask:{action:'edit'}});
  assert.equal(f.requests.length,1);
  assert.ok(f.requests[0].images.length===1 && f.requests[0].images[0].equals(blue));
});
