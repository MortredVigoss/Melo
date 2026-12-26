import test from 'node:test';
import assert from 'node:assert/strict';
import {delegateTask} from './delegate.js';
import {runConfiguredMember} from '../testSupport/directAgentFixture.js';
import {validateTeamPlan} from './team.js';
import {runAgentTeam} from '../testSupport/directAgentFixture.js';
import {emptyCapabilities,normalizeCapabilities} from '../domain/agent/capabilities.js';
import {runSubAgent} from '../testSupport/directAgentFixture.js';
const caps=normalizeCapabilities({readFiles:true,writeFiles:true,runCommands:true,delegate:true});
const profile=(id,extra={})=>({id,name:id,instructions:`Identity of ${id}`,model:`model-${id}`,capabilities:caps,collaboration:{maxTokens:32000,...extra}});

test('configured member uses its own persona/model, intersection and handoff',async()=>{
 let seen;const member=await runConfiguredMember({profile:profile('builder'),parentCapabilities:emptyCapabilities(),allowedToolIds:['bash','file_write'],task:'implement',config:{model:'parent'},run:opts=>runSubAgent({...opts,replyFn:async request=>{seen=request;return JSON.stringify({conclusion:'Finished',evidence:['checked fixture'],changedFiles:[],unfinished:[]});}})});
 assert.equal(seen.model,'model-builder');assert.match(seen.systemPrompt,/Identity of builder/);assert.equal(seen.nativeWebSearchEnabled,false);assert.equal(member.handoff.conclusion,'Finished');assert.equal(member.handoff.status,'completed');assert.equal(member.usage.estimatedCost,null);
});
test('parallel teams serialize writers across separate runs while readers remain parallel',async()=>{
 let running=0,peak=0;
 const run=async()=>{running++;peak=Math.max(peak,running);await new Promise(r=>setTimeout(r,15));running--;return {ok:true,output:'checked'};};
 await Promise.all(['a','b'].map(id=>runConfiguredMember({profile:profile(id),parentCapabilities:caps,config:{},task:'write',workspacePath:'/tmp/melo-member-lock-proof',run})));
 assert.equal(peak,1);peak=0;
 await Promise.all(['a','b'].map(id=>runConfiguredMember({profile:{...profile(id),capabilities:normalizeCapabilities({readFiles:true})},parentCapabilities:caps,config:{},task:'read',workspacePath:'/tmp/melo-member-lock-proof',run})));
 assert.equal(peak,2);
});
test('review loop consumes structured handoffs and stops at a bounded approved round',async()=>{
 let reviews=0;const received=[];
 const team=await runAgentTeam({plan:{members:['maker','checker'],mode:'review-loop',maxRounds:2},task:'change',config:{},capabilities:caps,agentProfiles:{maker:profile('maker'),checker:profile('checker')},run:async opts=>{
  received.push(opts.instructions);const review=opts.roleId==='checker'?(++reviews===2?'approve':'revise'):null;
  return {ok:true,output:JSON.stringify({conclusion:'result',evidence:['test'],unfinished:[],review})};
 }});
 assert.equal(team.results.length,4);assert.equal(team.accepted,true);assert.match(received[1],/"subtask"/);assert.match(received[2],/"review":"revise"/);
 assert.equal(validateTeamPlan({members:['maker','checker'],mode:'review-loop',maxRounds:999}).maxRounds,5);
});
test('a member whose time is up hands over what it has; cancellation stops queued members',async()=>{
 const {createRequestContext}=await import('../runtime/requestContext.js');
 const {createRunBudget}=await import('../runtime/runBudget.js');
 const {runWithRequestContext}=await import('../runtime/requestScope.js');
 const waits=outcome=>async({signal})=>{await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));return outcome;};
 const limited=(run,events)=>runWithRequestContext(createRequestContext({budget:createRunBudget({overrides:{deadlineMs:30}})}),()=>runConfiguredMember({profile:profile('slow'),parentCapabilities:caps,config:{},task:'slow',sseEmitter:(type,event)=>events.push(event),run}));
 // The parent has 30 ms left, so the member's time limit ends there whatever its own setting is.
 const events=[];
 const member=await limited(waits({ok:false,output:'two of three pages read',meta:{observations:[{id:'page'}]}}),events);
 assert.equal(member.ok,false);assert.equal(member.handoff.conclusion,'two of three pages read');assert.deepEqual(member.meta.observations,[{id:'page'}]);
 // Nobody stopped this member: it used to read "已取消" (2026-11-10 audit).
 assert.equal(member.handoff.status,'budget-exceeded');assert.equal(member.cancelled,false);assert.equal(events.at(-1).status,'interrupted');
 // An answer that was written in time is an answer.
 const written=await limited(waits({ok:true,output:'finished answer'}),[]);
 assert.deepEqual([written.ok,written.handoff.status,written.handoff.conclusion],[true,'completed','finished answer']);
 // A stop by the user is still a cancellation.
 const stop=new AbortController();setTimeout(()=>stop.abort(),10);
 const stopped=await runConfiguredMember({profile:profile('slow'),parentCapabilities:caps,config:{},task:'slow',signal:stop.signal,run:waits({ok:true,output:'late'})});
 assert.equal(stopped.handoff.status,'cancelled');assert.equal(stopped.cancelled,true);
 const c=new AbortController();let calls=0;
 const result=await runAgentTeam({plan:{members:['one','two']},task:'task',config:{},signal:c.signal,capabilities:caps,agentProfiles:{one:profile('one'),two:profile('two')},run:async()=>{calls++;c.abort();return {ok:true,output:'cancel'};}});
 assert.equal(calls,1);assert.ok(result.results.every(r=>r.cancelled));
});
test('forged targets, missing capability, cycle and depth cap fail without starting a member',async()=>{
 const ctx={agentId:'main',capabilities:caps,collaboration:{canDelegate:true,delegateTargets:['child'],maxDelegationDepth:1},agentProfiles:{child:profile('child')},config:{}};
 for(const [args,context] of [[{agentId:'unknown'},ctx],[{agentId:'child'},{...ctx,capabilities:emptyCapabilities()}],[{agentId:'child'},{...ctx,agentDepth:1}],[{agentId:'child'},{...ctx,ancestry:['child']}]])assert.equal((await delegateTask({...args,task:'try'},context)).error,'DELEGATION_DENIED');
});
test('a retired built-in lane stays undelegatable even when old settings still list it',async()=>{
 const {capabilityScopeForProfile}=await import('../domain/agent/capabilityScope.js');
 const ctx={agentId:'main',capabilities:caps,collaboration:{canDelegate:true,delegateTargets:['research','custom-1'],maxDelegationDepth:2},agentProfiles:{research:profile('research'),'custom-1':profile('custom-1')},config:{},requestContext:{capabilityScope:capabilityScopeForProfile(profile('main'))}};
 // Control: the same authorized context lets a user-created Agent past the delegation check (it then stops at the member run's own scope check).
 assert.notEqual((await delegateTask({agentId:'custom-1',task:'draft it'},ctx)).error,'DELEGATION_DENIED');
 assert.equal((await delegateTask({agentId:'research',task:'look it up'},ctx)).error,'DELEGATION_DENIED');
});
test('token budget prevents a provider request when required context is already too large',async()=>{
 let calls=0;const result=await runSubAgent({task:'work',agentProfile:profile('member'),maxTokens:1,config:{model:'fixture'},replyFn:async()=>{calls++;return 'should not run';}});
 assert.equal(calls,0);assert.equal(result.meta.budgetExceeded,true);assert.equal(result.meta.completion.outcome,'budget_exhausted');
});

test('a cancelled executor keeps its workspace writer lease until the real tool settles',async()=>{
 const {withWorkspaceWriter}=await import('./workspaceScheduling.js');
 const {executeTool}=await import('../testSupport/directAgentFixture.js');
 const controller=new AbortController();let release,started,second=false;
 const ready=new Promise(resolve=>{started=resolve;});
 const work=new Promise(resolve=>{release=resolve;});
 const first=withWorkspaceWriter('/tmp/melo-writer-drain-fixture',controller.signal,()=>executeTool({id:'file_write',requiresPermission:false,run:async()=>{started();await work;return{ok:true,output:'done'};}},{},{signal:controller.signal}));
 await ready;controller.abort();
 const next=withWorkspaceWriter('/tmp/melo-writer-drain-fixture',undefined,async()=>{second=true;});
 await new Promise(resolve=>setTimeout(resolve,25));assert.equal(second,false);
 release();await Promise.all([first,next]);assert.equal(second,true);
});
test('run budget (C1): a member runs on a child budget — timeout ≤ parent remaining, usage charged to the parent',async()=>{
 const {createRequestContext}=await import('../runtime/requestContext.js');
 const {createRunBudget,remainingMs,budgetExhausted}=await import('../runtime/runBudget.js');
 const {runWithRequestContext,currentRequestContext}=await import('../runtime/requestScope.js');
 let now=0;const parentBudget=createRunBudget({now:()=>now,overrides:{deadlineMs:120000,maxInputTokens:32000}});
 now=50000; // 70 s remain. The narrowed member reserves half for delivery.
 let child, timeout;
 const member=await runWithRequestContext(createRequestContext({budget:parentBudget}),()=>runConfiguredMember({profile:profile('scout',{timeoutMs:180000}),parentCapabilities:caps,config:{},task:'look',
  run:opts=>runSubAgent({...opts,replyFn:async request=>{child=currentRequestContext().budget;timeout=request.timeoutMs;
   request.onProviderResponse?.({requestedModel:request.model,usage:{input:700,output:5,cached:0,cacheWrite:0}});return JSON.stringify({conclusion:'Seen',evidence:[],changedFiles:[],unfinished:[]});}})}));
 assert.equal(member.handoff.status,'completed');
 assert.equal(remainingMs(parentBudget),70000);
 assert.equal(child.delivery.deadlineMs,35000);
 assert.equal(timeout,35000,'request time excludes delivery and cannot outlive the parent');
 assert.equal(child.parent,parentBudget);assert.ok(remainingMs(child)<=remainingMs(parentBudget));assert.ok(child.deadlineAt<=parentBudget.deadlineAt);
 assert.equal(child.used.inputTokens,700);assert.equal(parentBudget.used.inputTokens,700,'member usage lands on the parent');assert.equal(parentBudget.used.providerCalls,1);
 // Once the parent pool is gone a new member stops before its first request.
 parentBudget.used.inputTokens=32000;
 const starved=await runWithRequestContext(createRequestContext({budget:parentBudget}),()=>runConfiguredMember({profile:profile('late'),parentCapabilities:caps,config:{},task:'more',
  run:opts=>runSubAgent({...opts,replyFn:async()=>{throw new Error('must not request');}})}));
 assert.equal(starved.ok,false);assert.equal(starved.error,'BUDGET_EXHAUSTED');assert.equal(budgetExhausted(parentBudget).reason,'input-tokens');
});

test('handoff consumption isolates null, empty and malformed replies and keeps host failures authoritative',async()=>{
  const {createMemberHandoff} = await import('./handoff.js');
  for (const output of ['null','{}','', '   ', '{"status":"completed","conclusion":"","review":"approve"}'])
    assert.equal(createMemberHandoff('task',{ok:true,output},{}).status,'failed',output);
  const response=JSON.stringify({status:'completed',conclusion:'done',review:'approve',unfinished:[]});
  const handoff=createMemberHandoff('task',{ok:true,output:response,meta:{completion:{version:1,outcome:'partial',summary:'missing'}}},{});
  assert.equal(handoff.status,'failed');
  assert.equal(handoff.review,null);
  assert.equal(createMemberHandoff('task',{ok:true,output:'plain text'},{}).status,'completed');
});

test('delegation blocks a stale self target even if ancestry was supplied as an empty list',async()=>{
  const {capabilityScopeForProfile} = await import('../domain/agent/capabilityScope.js');
  const ctx={agentId:'main',ancestry:[],capabilities:caps,collaboration:{canDelegate:true,delegateTargets:['main']},
    agentProfiles:{main:profile('main')},config:{},requestContext:{capabilityScope:capabilityScopeForProfile(profile('main'))}};
  assert.equal((await delegateTask({agentId:'main',task:'draft'},ctx)).error,'DELEGATION_DENIED');
});

test('a delegated member that hits a hard budget returns a structured failure handoff for history',async()=>{
  const {capabilityScopeForProfile} = await import('../domain/agent/capabilityScope.js');
  const {createRunBudget}=await import('../runtime/runBudget.js');
  const {runWithRequestContext}=await import('../runtime/requestScope.js');
  const {projectToolResultForPersist}=await import('../services/chat/toolResultProjection.js');
  const budget=createRunBudget({overrides:{maxInputTokens:1}});
  budget.used.inputTokens=1;
  const parent={capabilityScope:capabilityScopeForProfile(profile('main')),budget};
  const ctx={agentId:'main',capabilities:caps,collaboration:{canDelegate:true,delegateTargets:['peer']},
    agentProfiles:{peer:profile('peer')},allowedToolIds:[],config:{authMode:'unset',model:'fixture',modelResolvedForTurn:true}};
  const result=await runWithRequestContext(parent,()=>delegateTask({agentId:'peer',task:'draft'},ctx));
  assert.equal(result.ok,false);
  assert.equal(result.error,'BUDGET_EXHAUSTED');
  assert.equal(budget.used.providerCalls,0);
  const persisted=projectToolResultForPersist({id:'call',name:'delegate'},result);
  assert.equal(persisted.handoff?.status,'budget-exceeded');
  assert.equal(persisted.member.agentId,'peer');
  assert.equal(JSON.parse(result.output).status,persisted.handoff.status);
});

test('native and text delegation advertise the same authorized targets without leaking across requests',async()=>{
  const {scopeDelegationTools}=await import('./delegationTargets.js');
  const {delegateTool}=await import('./delegate.js');
  const tools=[delegateTool,{id:'file_read'}];
  const before=JSON.stringify(delegateTool);
  const [a]=scopeDelegationTools(tools,['peer-1','peer-2']);
  const [b]=scopeDelegationTools(tools,['peer-3']);
  assert.deepEqual(a.parametersSchema.properties.agentId.enum,['peer-1','peer-2']);
  assert.equal(a.examples[0].agentId,'peer-1');
  assert.match(a.parametersSchema.properties.agentId.description,/peer-2/);
  assert.doesNotMatch(JSON.stringify(b),/peer-1|peer-2|custom-1/);
  assert.deepEqual(scopeDelegationTools(tools,[]),[tools[1]]);
  assert.equal(JSON.stringify(delegateTool),before);
  assert.equal(a.run,delegateTool.run);
});

test('member acceptance validates the full unfinished list before wire normalization', async () => {
  const {createMemberHandoff} = await import('./handoff.js');
  const check = unfinished => createMemberHandoff('review',{ok:true,output:JSON.stringify({
    status:'completed',review:'approve',conclusion:'passed',unfinished
  })});
  for (const remaining of ['tests not run', undefined, null, {}, [''], [false], [null], [' '.repeat(201)+'remaining'],
    [...Array(8).fill(''), 'tests not run']]) {
    const result = check(remaining);
    assert.equal(result.status,'failed',JSON.stringify(remaining));
    assert.equal(result.review,null);
  }
  assert.equal(check([]).review,'approve');
});
