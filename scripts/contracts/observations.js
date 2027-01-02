import { mkdir, writeFile, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { mismatch } from './harness.js';
import { imageCases } from './fixtures.js';

// Run only in the isolated CLI child. Intercept the serialized provider boundary,
// never load an account or send a real request. Every case has its own store.
const require = createRequire(join(process.cwd(),'scripts/contracts/observations.js'));
const origin = 'https://fixture.invalid';
async function observe(call, run) {
  const saved = globalThis.fetch;
  let unexpected = false;
  globalThis.fetch = async (url, init) => {
    if (new URL(url).origin !== origin || init?.method !== 'POST') {
      unexpected = true;
      throw Error('Unexpected provider request');
    }
    return call(init.body, new URL(url).pathname);
  };
  try {
    const result = await run();
    if (unexpected) throw Error('Unrecognized network operation in contract fixture');
    return result;
  } finally { globalThis.fetch = saved; }
}

async function approvals(run, temporary) {
  const {createApproval,executeApproval} = require('../../src/services/approval/approvalMutations.js');
  const {updateStateAtomically,loadState} = require('../../src/state/stateStore.js');
  const {recoverApprovalRuns} = require('../../src/domain/approval/approvalService.js');
  const {createRequestContext} = require('../../src/runtime/requestContext.js');
  const {runWithRequestContext} = require('../../src/runtime/requestScope.js');
  for (const [scenario, respond] of [
    ['confirmed',()=>Response.json({output:'saved'})],
    ['disconnected',()=>{throw new TypeError('Lost response');}],
    ['truncated',()=>new Response('{"output":')],
    ['pending',()=>Response.json({status:'running'},{status:202})],
  ]) {
    const id = 'approval.' + scenario;
    if (!run.selected(id)) continue;
    const home = await mkdtemp(join(temporary,'approval-'));
    const context = createRequestContext({home});
    let posts=0;
    const actual = await observe(() => {posts++; return respond();}, () =>
      runWithRequestContext(context, async () => {
        await updateStateAtomically(state=>{
          state.settings.enabledConnectorIds=['probe'];
          state.externalConnectors=[{id:'probe',name:'Fixture',endpoint:origin,manifest:{tools:[{name:'write'}]}}];
          state.approvals=[];
        }, {home});
        await createApproval({kind:'external-tool',projectId:null,payload:{connectorId:'probe',toolName:'write'}});
        const approval=(await loadState({home})).approvals[0].id;
        const invoke=async()=> {
          try { return (await executeApproval(approval)).replayed ? 'replay' : 'returned'; }
          catch (e) { return e.code === 'APPROVAL_NOT_PENDING' ? 'blocked' : 'failed'; }
        };
        const first=await invoke();
        const before=(await loadState({home})).approvals[0].status;
        await updateStateAtomically(recoverApprovalRuns,{home});
        const second=await invoke();
        return {first,before,after:(await loadState({home})).approvals[0].status,second,posts};
      }));
    const expected = scenario==='confirmed'
      ? {first:'returned',before:'approved',after:'approved',second:'replay',posts:1}
      : {first:'failed',before:'uncertain',after:'uncertain',second:'blocked',posts:1};
    run.record(id,mismatch('approval-outcome',expected,actual),'approval',{observed:actual});
  }
}

async function images(run, temporary) {
  const sharp = require('sharp');
  const palette=await Promise.all(['#ff0000','#0000ff','#00ff00'].map(background =>
    sharp({create:{width:512,height:512,channels:4,background}}).png().toBuffer()));
  const {sendChatMessage}=require('../../src/services/chat/sendChatMessage.js');
  const {beginSupplements,addSupplement,endSupplements,readSupplements}=require('../../src/services/chat/supplements.js');
  const {parseInterpretation}=require('../../shared/agent/interpretation/parse.js');
  const {clearInterpretationCache}=require('../../src/services/chat/interpretation/turnInterpretation.js');
  const {createRequestContext}=require('../../src/runtime/requestContext.js');
  const {drainPostTurnTasks}=require('../../src/runtime/postTurnTasks.js');
  const {waitForLoopTraceWrites}=require('../../src/runtime/loopTrace.js');
  const {loadState}=require('../../src/state/stateStore.js');
  for(const spec of imageCases()) {
    if (!run.selected(spec.id)) continue;
    // Give each project a sibling workspace. The private store is not a
    // project directory and must remain protected even in contract runs.
    const home=await mkdtemp(join(temporary,'image-'));
    const workspace=await mkdtemp(join(temporary,'project-'));
    await mkdir(join(home,'desktop'));
    const baseUrl=origin+'/v1', model='fixture-image', key='fixture';
    await writeFile(join(home,'config.json'),JSON.stringify({
      authMode:'local',model,baseUrl,apiKey:key,
      imageSettings:{engine:'openai-api',profileId:'fixture',model},
      llmProfiles:{fixture:{id:'fixture',name:'Fixture',authMode:'api-key',apiProtocol:'chat-completions',baseUrl,apiKey:key,model}}
    }));
    await writeFile(join(home,'desktop/state.json'),JSON.stringify({
      chats:[{id:'chat',title:'Probe',projectId:'example',messages:[]}],
      projects:[{id:'example',title:'Probe',workspacePath:workspace}]}));
    const requestId=spec.id, content='逐张调亮这些照片';
    clearInterpretationCache();
    // The host now needs a model reading before it can spend on a picture.
    // Only the interpretation is supplied: grouping and dispatch stay in production.
    const picture=(target,imageGrouping,imagePlanUpdate)=>({kind:'generate_media',medium:'image',revises:true,
      target,imageGrouping,imagePlanUpdate,confidence:0.95});
    const reading={taskType:'creative',risk:'normal',restrictions:[],needsCurrentData:false,
      continuesPrevious:false,replyLanguage:'zh-CN',refersToPreviousAttachment:false,
      linksToRead:[],requestedEffects:[picture(content,'each','unspecified')]};
    const env={MELO_AUTH_MODE:'local',MELO_BASE_URL:baseUrl,OPENAI_BASE_URL:baseUrl,MELO_API_KEY:key,
      OPENAI_API_KEY:key,MELO_MODEL:model,MELO_INTERPRETATION:'restrictions=model,authorization=model',
      MELO_MOCK_RESPONSE:JSON.stringify(reading)};
    const context=()=>createRequestContext({home,chatId:'chat',requestId,env});
    const order=spec.size===2?[0,1]:[2,0,1];
    const attachments=order.map(i=>({id:'item'+i,kind:'image',url:'data:image/png;base64,'+palette[i].toString('base64')}));
    const dispatch=()=>sendChatMessage({chatId:'chat',requestId,content,attachments,context:context(),imageTask:null,skipBootstrap:true});
    const received=[];
    let acknowledged=!spec.change;
    const turn=beginSupplements('chat',context(),content);
    try {
      await observe(async (form, path)=>{
        if (!path.endsWith('/images/edits') || !(form instanceof FormData)) throw Error('Unexpected image dispatch');
        const bytes=await Promise.all(form.getAll('image[]').map(file=>file.arrayBuffer()));
        received.push(bytes.map(buffer=>palette.findIndex(p=>p.equals(Buffer.from(buffer)))));
        if (received.length===spec.at && spec.change) {
          readSupplements('chat',context(),async text=>{
            const amendment={...reading,continuesPrevious:true,
              restrictions:spec.kind==='revoke'?[{limit:'noTools',quote:text}]:[],
              requestedEffects:spec.kind==='revoke'?[]:[spec.kind==='regroup'
                ?picture(text,'together','revise'):picture(text,'each','confirm')]};
            return {...parseInterpretation(JSON.stringify(amendment),{text}),
              modes:{restrictions:'model',authorization:'model'},text};
          });
          acknowledged=!!addSupplement('chat',spec.change,{home,requestId,supplementId:'amend'});
        }
        return Response.json({model,data:[{b64_json:palette[1].toString('base64')}]});
      },async()=>{
        const result=await dispatch();
        const message=(await loadState({home})).chats[0].messages.find(m=>m.id===result.assistantMessage?.id);
        const completion=message?.metadata?.completion;
        const count=received.length;
        const replay=await dispatch();
        const actual={received,acknowledged,outcome:result.outcome,saved:completion?.completedSteps,reason:completion?.reason,
          replay:replay.replayed,added:received.length-count};
        const n=spec.halt?spec.at:spec.size;
        const expected={received:order.slice(0,n).map(i=>[i]),acknowledged:true,
          outcome:spec.halt?'partial':'completed',saved:n,
          reason:spec.kind==='regroup'?'IMAGE_PLAN_CHANGED':spec.halt?'IMAGE_PERMISSION_REVOKED':'IMAGE_SAVED',
          replay:true,added:0};
        run.record(spec.id,mismatch('image-boundary',expected,actual),'image',{observed:actual});
      });
    } finally {
      endSupplements('chat',turn);
      await drainPostTurnTasks(home);
      await waitForLoopTraceWrites(home);
    }
  }
}

export async function checkHosts(run,temporary) {
  await operations(run,temporary);
  await approvals(run,temporary);
  if ([...imageCases()].some(spec=>run.selected(spec.id))) await images(run,temporary);
}

async function operations(run, temporary) {
  const {reserveTaskOperation} = require('../../src/services/task/operationLedger.js');
  const {reserveTurnEffect,createTurnEffects} = require('../../src/runtime/turnEffects.js');
  const tool = {id:'fixture_send',effect:'write',requiresPermission:true};
  for (const [name, first, nextId, value, expected] of [
    ['same',{ok:true},'one',1,'replayed'],
    ['edited',{ok:true},'one',2,'OPERATION_ID_CONFLICT'],
    ['new',{ok:true},'two',1,'admitted'],
    ['unknown',{ok:false,meta:{aborted:true}},'two',1,'OPERATION_UNCERTAIN'],
    ['denied-after-start',{ok:false,meta:{denied:true,executionStarted:true}},'two',1,'OPERATION_UNCERTAIN'],
    ['unstarted',{ok:false,meta:{executionStarted:false}},'two',1,'admitted'],
  ]) {
    const id='operation.'+name;
    if (!run.selected(id)) continue;
    const home=await mkdtemp(join(temporary,'ticket-'));
    const claim=(invocationId,n)=>reserveTaskOperation({home,taskId:'task',tool,invocationId,args:{n}});
    claim('one',1).finish(first);
    const next=claim(nextId,value);
    const observed=next.result?.meta?.replayed?'replayed':next.result?.error || 'admitted';
    next.finish?.({ok:true});
    run.record(id,mismatch('same-operation',expected,observed),'operation',{observed});
  }
  if (run.selected('operation.late')) {
    const effects=createTurnEffects();
    const first=reserveTurnEffect(effects,tool,{},'here');
    first.finish({ok:true});
    first.finish({ok:false,meta:{executionStarted:false}});
    const next=reserveTurnEffect(effects,tool,{},'here');
    run.record('operation.late',mismatch('terminal-effect','successful',next.result?.meta?.priorStatus ?? 'released'),'operation');
  }
}
