import test from 'node:test';
import { limitsFound, limitsReader } from '../testSupport/messageReading.js';
import assert from 'node:assert/strict';
import {resolvePermission} from './permissions.js';
import {createRequestContext} from '../runtime/requestContext.js';
import {executeTool} from './executor.js';
import {runWithRequestContext} from '../runtime/requestScope.js';
import {emptyCapabilities,recommendedCapabilities} from '../domain/agent/capabilities.js';

const scope = (capabilities=emptyCapabilities(),legacy=false) => Object.freeze({agentId:'research',capabilities,legacy,source:'turn'});
const context = capabilityScope => ({...createRequestContext({home:'/tmp/melo-capability-scope-fixture',chatId:'chat'}),turnBinding:{role:'research',project:null},capabilityScope});
async function probe(requestContext,options={}) {
 let executed=0,permissions=0;
 const tool={id:'file_write',requiresPermission:true,run:async()=>{executed++;return{ok:true,output:'executed'};}};
 const call=()=>executeTool(tool,{path:'test.txt',content:'test'},{workspacePath:'/tmp/melo-capability-scope-fixture',...options,sseEmitter:(type,payload)=>{if(type==='tool_permission'){permissions++;resolvePermission(payload.requestId,true);}}});
 const result=await (requestContext?runWithRequestContext(requestContext,call):call());
 return {result,executed,permissions};
}
test('executor uses turn capabilities when caller omits capabilities',async()=>{
 const {result,executed,permissions}=await probe(context(scope()));
 assert.equal(result.error,'CAPABILITY_DENIED');assert.equal(result.meta.executionStarted,false);assert.equal(executed,0);assert.equal(permissions,0);
});
test('caller capabilities and replacement context cannot widen an active scope',async()=>{
 const {result,executed,permissions}=await probe(context(scope()),{capabilities:recommendedCapabilities('main'),requestContext:context(scope(null,true)),scopeResolved:true});
 assert.equal(result.error,'CAPABILITY_DENIED');assert.equal(executed,0);assert.equal(permissions,0);
});
test('unidentified execution fails closed even if caller supplies broad capabilities',async()=>{
 const {result,executed,permissions}=await probe(null,{capabilities:recommendedCapabilities('main'),agentId:'main'});
 assert.equal(result.error,'CAPABILITY_SCOPE_MISSING');assert.equal(result.meta.executionStarted,false);assert.equal(executed,0);assert.equal(permissions,0);
});
test('explicit legacy turn scope preserves the previous tool behavior',async()=>{
 const {result,executed}=await probe(context(scope(null,true)));
 assert.equal(result.ok,true);assert.equal(executed,1);
});

test('member scopes intersect both directions and cannot widen via a nested executor call',async()=>{
 const {runConfiguredMember}=await import('../agents/delegate.js');
 for (const [parentCaps,memberCaps] of [[emptyCapabilities(),recommendedCapabilities('builder')],[recommendedCapabilities('main'),emptyCapabilities()]]) {
  let runs=0,permissions=0;
  const result=await runWithRequestContext(context(scope(parentCaps)),()=>runConfiguredMember({profile:{id:'builder',name:'Builder',capabilities:memberCaps},parentCapabilities:recommendedCapabilities('main'),config:{},task:'try',run:async()=>{
   const result=await executeTool({id:'file_write',run:()=>{runs++;}},{},{sseEmitter:()=>permissions++});
   assert.equal(result.error,'CAPABILITY_DENIED');return result;
  }}));
  assert.equal(result.ok,false);assert.equal(runs,0);assert.equal(permissions,0);
 }
});
test('turn captures a frozen profile in the start transaction and remains restrictive after a settings edit',async t=>{
 const {mkdtemp,rm}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const {updateStateAtomically}=await import('../state/stateStore.js');const {beginChatRun}=await import('../services/chat/turnLedger.js');
 const home=await mkdtemp(join(tmpdir(),'melo-scope-turn-'));t.after(()=>rm(home,{recursive:true,force:true}));
 await updateStateAtomically(s=>{s.agentProfiles.research.capabilities=emptyCapabilities();s.chats.push({id:'chat',agentId:'research',projectId:null,messages:[]});},{home});
 const initial=createRequestContext({home,chatId:'chat',requestId:'request'});
 const {turnBinding}=await beginChatRun({chatId:'chat',content:'test'},initial);
 assert.equal(Object.isFrozen(turnBinding.capabilityScope.capabilities),true);
 await updateStateAtomically(s=>{s.agentProfiles.research.capabilities=recommendedCapabilities('main');},{home});
 const {result,executed}=await probe({...initial,turnBinding});assert.equal(result.error,'CAPABILITY_DENIED');assert.equal(executed,0);
 const fallback=await probe({...initial,turnBinding:{role:'missing-agent',project:null}});assert.equal(fallback.result.error,'CAPABILITY_SCOPE_MISSING');assert.equal(fallback.executed,0);
});
test('skill allowlist reaches ambient context; omitted nested options and native features cannot bypass it',async()=>{
 const {runSkill}=await import('../agents/skillExecutor.js');const {registerTool,unregisterTool}=await import('./registryCore.js');
 let nested=0,permissions=0,seen,skillTools=0;
 registerTool({id:'calculator',name:'Calculator fixture',description:'Test fixture',parametersSchema:{type:'object',properties:{}},requiresPermission:false,run:async()=>{
  skillTools++;const denied=await executeTool({id:'file_write',run:()=>{nested++;}},{},{sseEmitter:()=>permissions++});assert.equal(denied.error,'CAPABILITY_DENIED');return {ok:true,output:'checked'};
 }});
 try {
  let count=0;
  await runWithRequestContext(context(scope(recommendedCapabilities('main'))),()=>runSkill({skill:{id:'fixture',type:'executable',name:'fixture',systemPrompt:'test',toolWhitelist:['calculator'],maxIterations:3},config:{model:'fixture'},replyFn:async request=>{seen=request;return count++===0?'<tool_call>{"name":"calculator","arguments":{}}</tool_call>':'done';}}));
  assert.equal(seen.nativeWebSearchEnabled,false);assert.equal(nested,0);assert.equal(permissions,0);assert.equal(skillTools,1);
 } finally {unregisterTool('calculator');}
});

test('explicit user tool/network restrictions refuse execution before permissions or grants',async()=>{
 const {initialTurnPolicy}=await import('../../shared/agent/turnAccess.js');
 const policy=limit=>initialTurnPolicy(limitsFound(limit));
 for(const [limit,id] of [['noTools','calculator'],['noNetwork','fetch_url'],['noSearch','web_search']]) {
  let runs=0,permissions=0;
  const ctx={...context(scope(null,true)),requestToolPolicy:policy(limit)};
  const result=await runWithRequestContext(ctx,()=>executeTool({id,requiresPermission:true,run:()=>{runs++;return {ok:true,output:'bad'};}},{},{sseEmitter:()=>permissions++}));
  assert.equal(result.error,'REQUEST_TOOL_DENIED');assert.equal(result.meta.executionStarted,false);
  assert.equal(runs,0);assert.equal(permissions,0);
 }
 const {requestAllowsTool}=await import('../../shared/agent/retrieval/requestPolicy.js');
 assert.equal(requestAllowsTool('calculator',policy('noNetwork')),true);
 assert.equal(requestAllowsTool('fetch_url',policy('noSearch')),true);
});

test('a live local-tool revocation prevents execution and permission prompts even with a prior grant',async()=>{
  const {beginSupplements,addSupplement,supplementPolicy,endSupplements,readSupplements}=await import('../services/chat/supplements.js');
  const {requestAllowsTool}=await import('../../shared/agent/retrieval/requestPolicy.js');
  const owner={home:'fixture',requestId:'local-policy'},chatId='local-policy';
  const run=beginSupplements(chatId,owner,'check the calendar');
  readSupplements(chatId,owner,limitsReader({'不要使用本地工具，请联网搜索':['noLocalTools'],'不要联网':['noNetwork']}));
  try {
    const policy=supplementPolicy(chatId,{},owner);
    const ctx={...context(scope(null,true)),requestToolPolicy:policy};
    assert.equal(requestAllowsTool('calculator',policy),true);
    assert.ok(addSupplement(chatId,'不要使用本地工具，请联网搜索',{...owner,supplementId:'one'}));
    await run.readings.get('one');
    const {result,executed,permissions}=await probe(ctx);
    assert.equal(result.error,'REQUEST_TOOL_DENIED');
    assert.equal(result.meta.executionStarted,false);
    assert.equal(executed,0);assert.equal(permissions,0);
    assert.equal(requestAllowsTool('web_search',policy),true);
    assert.ok(addSupplement(chatId,'不要联网',{...owner,supplementId:'two'}));
    await run.readings.get('two');
    assert.equal(requestAllowsTool('web_search',policy),false);
    assert.equal(requestAllowsTool('calculator',policy),false);
  } finally { endSupplements(chatId,run); }
});

test('a tool already waiting for its own approval observes a live revocation before committing',async()=>{
  const {beginSupplements,addSupplement,supplementPolicy,endSupplements,readSupplements}=await import('../services/chat/supplements.js');
  const owner={home:'fixture',requestId:'delayed'},chatId='inner-approval';
  const run=beginSupplements(chatId,owner);
  readSupplements(chatId,owner,limitsReader({'不要再用任何工具':['noTools']}));
  let started=0,changes=0;
  try {
    const ctx={...context(scope(null,true)),requestToolPolicy:supplementPolicy(chatId,{},owner)};
    const tool={id:'calculator',requiresPermission:false,run:async(_,call)=>{
      started++;
      await Promise.resolve();
      assert.ok(addSupplement(chatId,'不要再用任何工具',{...owner,supplementId:'stop'}));
      await run.readings.get('stop');
      call.signal.throwIfAborted();
      changes++;
      return {ok:true,output:'done'};
    }};
    const result=await runWithRequestContext(ctx,()=>executeTool(tool,{}));
    assert.equal(started,1);
    assert.equal(changes,0);
    assert.equal(result.ok,false);
  } finally {endSupplements(chatId,run);}
});

test('revocation closes the matching live approval only, suppressing unrelated late events', async () => {
  const {beginSupplements,addSupplement,supplementPolicy,endSupplements,readSupplements}=await import('../services/chat/supplements.js');
  const {requestPermission,getPendingPermissions}=await import('./permissions.js');
  const owner={home:'fixture',requestId:'close'},chatId='inner-close', run=beginSupplements(chatId,owner);
  readSupplements(chatId,owner,limitsReader({'不要再用任何工具':['noTools']}));
  const seen=[],opened=Promise.withResolvers(),finished=Promise.withResolvers();
  try {
    const ctx={...context(scope(null,true)),chatId,requestToolPolicy:supplementPolicy(chatId,{},owner)};
    const tool={id:'calculator',requiresPermission:false,run:async(_,call)=>{
      try { await requestPermission('bash',{command:'pwd'},call.sseEmitter,call.signal,chatId,ctx); }
      finally {
        call.sseEmitter('tool_permission_closed',{requestId:'foreign'});
        call.sseEmitter('tool_permission',{requestId:'unrelated'});
        call.sseEmitter('content',{text:'late'});
        finished.resolve();
      }
      return {ok:true,output:'unreachable'};
    }};
    const result=runWithRequestContext(ctx,()=>executeTool(tool,{}, {chatId,sseEmitter:(event,data)=>{
      if (event==='execution_event') return;
      seen.push([event,data.requestId]);
      if(event==='tool_permission')opened.resolve(data.requestId);
    }}));
    const id=await Promise.race([opened.promise,result.then(()=>assert.fail('no approval issued'))]);
    assert.ok(getPendingPermissions().includes(id));
    assert.ok(addSupplement(chatId,'不要再用任何工具',{...owner,supplementId:'stop'}));
    assert.equal((await result).ok,false);
    await finished.promise;
    assert.equal(getPendingPermissions().length,0);
    assert.deepEqual(seen,[['tool_permission',id],['tool_permission_closed',id]]);
  } finally {endSupplements(chatId,run);}
});

test('limits read from the message are enforced at dispatch, and an unread message asks before going online',async()=>{
 const {initialTurnPolicy}=await import('../../shared/agent/turnAccess.js');
 const call=async(tool,args,interpretation,approve=true)=>{
  let runs=0,prompts=0;
  const result=await runWithRequestContext({...context(scope(null,true)),requestToolPolicy:initialTurnPolicy(interpretation)},()=>executeTool({requiresPermission:false,run:async()=>{runs++;return{ok:true,output:'done'};},...tool},args,
   {workspacePath:'/tmp/melo-capability-scope-fixture',sseEmitter:(type,payload)=>{if(type==='tool_permission'){prompts++;resolvePermission(payload.requestId,approve);}}}));
  return {error:result.error,runs,prompts};
 };
 const fetch={id:'fetch_url',capability:'network'},missing={modes:{restrictions:'model'},ok:false,reason:'TIMEOUT'};
 assert.deepEqual(await call(fetch,{url:'https://example.com'},limitsFound()),{error:undefined,runs:1,prompts:0});
 assert.deepEqual(await call(fetch,{url:'https://example.com'},limitsFound('noNetwork')),{error:'REQUEST_TOOL_DENIED',runs:0,prompts:0});
 assert.deepEqual(await call({id:'file_delete',capability:'writeFiles'},{paths:['a']},limitsFound('delete')),{error:'REQUEST_TOOL_DENIED',runs:0,prompts:0});
 assert.deepEqual(await call(fetch,{url:'https://example.com'},missing),{error:undefined,runs:1,prompts:1});
 assert.deepEqual(await call(fetch,{url:'https://example.com'},missing,false),{error:'PERMISSION_DENIED',runs:0,prompts:1});
 assert.deepEqual(await call({id:'glob',capability:'readFiles'},{pattern:'*'},missing),{error:undefined,runs:1,prompts:0},'local work does not ask');
});

test('the question about going online is asked once per turn, covers its members and leaves no rule',async()=>{
 const {initialTurnPolicy}=await import('../../shared/agent/turnAccess.js');
 const {createTurnEffects}=await import('../runtime/turnEffects.js');
 const {checkPermissionRule}=await import('./permissions.js');
 const missing={modes:{restrictions:'model'},ok:false,reason:'TIMEOUT'};
 const turn=()=>({...context(scope(null,true)),turnEffects:createTurnEffects(),requestToolPolicy:initialTurnPolicy(missing)});
 const cards=[];
 const call=(ctx,id,{granted=true,answer='session',surface=true,...tool}={})=>runWithRequestContext(ctx,()=>executeTool({id,capability:'network',requiresPermission:false,run:async()=>({ok:true,output:'done'}),...tool},{},{chatId:'chat',workspacePath:'/tmp/melo-capability-scope-fixture',
  ...(surface?{sseEmitter:(type,payload)=>{if(type==='tool_permission'){cards.push(payload.kind || payload.toolId);resolvePermission(payload.requestId,granted,payload.kind?answer:'once');}}}:{})}));
 const first=turn(),member={...first,turnBinding:{role:'writer',project:null}};
 const together=await Promise.all([call(first,'web_search'),call(member,'fetch_url')]);
 assert.deepEqual(together.map(r=>r.ok),[true,true]);assert.equal((await call(first,'translate')).ok,true);assert.deepEqual(cards,['task_scope']);
 assert.equal(await checkPermissionRule('web_search',{},'chat'),'ask','the answer is not a rule');
 assert.equal((await call(turn(),'web_search')).ok,true);assert.equal(cards.length,2,'another turn asks again');
 const refused=turn();
 for(let i=0;i<2;i++)assert.equal((await call(refused,'web_search',{granted:false})).error,'PERMISSION_DENIED');
 assert.equal(cards.length,3,'a refusal holds for the turn');
 cards.length=0;
 assert.equal((await call(turn(),'location_probe',{requiresPermission:true})).ok,true);assert.deepEqual(cards,['location_probe'],'a call that asks anyway asks once');
 cards.length=0;
 const silent=await call({...turn(),permissionSurface:'none'},'web_search',{surface:false});
 assert.equal(silent.error,'PERMISSION_NO_SURFACE');assert.doesNotMatch(silent.output,/desktop app/);assert.match(silent.output,/again/);
});

test('producing media that was not clearly asked for needs one answer per turn',async()=>{
 const {initialTurnPolicy}=await import('../../shared/agent/turnAccess.js');
 const {createTurnEffects}=await import('../runtime/turnEffects.js');
 const reading=(effects,extra={})=>({modes:{authorization:'model',restrictions:'model'},ok:true,value:{restrictions:{sources:[]},effects},...extra});
 const asked={kind:'generate_media',medium:'image',verified:true,denied:false,confidence:0.9};
 const picture={id:'image',capability:args=>args.action==='info'?'readFiles':'generateMedia'};
 const turn=interpretation=>({...context(scope(null,true)),turnEffects:createTurnEffects(),requestToolPolicy:initialTurnPolicy(interpretation)});
 let cards=[];
 const call=(ctx,args,tool=picture)=>runWithRequestContext(ctx,()=>executeTool({requiresPermission:false,run:async()=>({ok:true,output:'done'}),...tool},args,{chatId:'chat',workspacePath:'/tmp/melo-capability-scope-fixture',
  sseEmitter:(type,payload)=>{if(type==='tool_permission'){cards.push(payload.confirm);resolvePermission(payload.requestId,true,'task');}}}));
 await call(turn(reading([asked])),{action:'generate'});assert.deepEqual(cards,[]);
 const unsure=turn(reading([{...asked,confidence:0.3}]));
 await call(unsure,{action:'info'});assert.deepEqual(cards,[]);
 await call(unsure,{action:'generate'});await call(unsure,{action:'generate',prompt:'b'});assert.deepEqual(cards,[['media']]);
 cards=[];const missing=turn(reading([],{ok:false,value:undefined}));
 await call(missing,{},{id:'fetch_url',capability:'network'});await call(missing,{action:'generate'});assert.deepEqual(cards,[['network'],['media']],'an answered topic is not asked again');
 cards=[];await call(turn(reading([],{ok:false,value:undefined})),{action:'generate'});assert.deepEqual(cards,[['network','media']],'one card for both');
 assert.equal((await call(turn(reading([{...asked,medium:'audio'}])),{action:'generate'})).ok,true);assert.equal(cards.length,2,'a request for sound does not cover a picture');
});

test('a grant waiting at dispatch does not start a write through a pending amendment', async t => {
  const { beginSupplements, readSupplements, addSupplement, endSupplements } = await import('../services/chat/supplements.js');
  const chat = 'hold-granted-write', run = beginSupplements(chat), reading = Promise.withResolvers();
  t.after(() => endSupplements(chat, run));
  readSupplements(chat, {}, () => reading.promise);
  const owner = { ...context(scope(recommendedCapabilities('main'))), requestToolPolicy:run.access.bind() };
  let calls=0, accepted=0;
  const tool={id:'file_edit',requiresPermission:true,run:async()=>{calls++;return {ok:true,output:'ok'};}};
  const result=await runWithRequestContext(owner,()=>executeTool(tool,{path:'a.txt'},{workspacePath:'/tmp/melo-capability-scope-fixture',sseEmitter:(type,payload)=>{
    if(type!=='tool_permission')return;
    if(addSupplement(chat,'extra',{home:owner.home}))accepted++;
    resolvePermission(payload.requestId,true);
    setImmediate(()=>reading.resolve(limitsFound('edit')));
  }}));
  assert.equal(accepted,1);
  assert.equal(calls,0);
  assert.equal(result.error,'REQUEST_TOOL_DENIED');
});
