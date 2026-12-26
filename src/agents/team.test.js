import { runtimeStageOutput } from '../../shared/agent/runtimeMessages.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {validateTeamPlan} from './team.js';
import {runAgentTeam} from '../testSupport/directAgentFixture.js';
import { summarizeUsage } from '../runtime/usage.js';
test('bounded concurrency, isolated role failures and reported cost',async()=>{
  let running=0, peak=0;const order=[];
  const team=await runAgentTeam({plan:{roles:['research','scout','reviewer'],concurrency:99},task:'fixture',config:{model:'fixture',modelPricing:{fixture:{input:1,output:2,cached:0.5,cacheWrite:1}}},run:async({roleId,onProviderResponse,instructions})=>{
    running++;peak=Math.max(peak,running);order.push([roleId,running,instructions]); await new Promise(r=>setTimeout(r,10));running--;
    onProviderResponse({requestedModel:'fixture',usage:{input:100,output:20,cached:0,cacheWrite:0}});
    if(roleId==='scout') throw new Error('fixture failure'); return {ok:true,output:'evidence'};
  }});
  // Two researchers overlap; the reviewer starts alone, after both, with their handoffs.
  assert.equal(peak,2);assert.equal(order[2][0],'reviewer');assert.equal(order[2][1],1);assert.match(order[2][2],/evidence/);assert.match(order[2][2],/fixture failure/);
  assert.equal(team.ok,false);assert.equal(team.results[0].ok,true);assert.match(team.results[1].output,/fixture failure/);assert.ok(team.usage.estimatedCost>0);
});
// Audit 2026-10-22: overlapping researchers stop writing that round (the
// workspace lease would serialise them) but keep their MCP servers and skills;
// a researcher that runs alone keeps everything.
test('parallel researchers keep MCP servers and skills and only stop writing; a lone researcher keeps everything',async()=>{
  const {normalizeCapabilities}=await import('../domain/agent/capabilities.js');
  const {normalizeAgentProfile}=await import('../state/agentProfiles.js');
  const full={readFiles:true,writeFiles:true,runCommands:true,network:true,knowledgeMemory:true,generateMedia:true,mcpServers:['playwright'],skills:['project-planner']};
  const agentProfiles=Object.fromEntries(['research','builder','reviewer'].map(id=>[id,{...normalizeAgentProfile(id,{}),capabilities:normalizeCapabilities(full)}]));
  const capabilities=normalizeCapabilities({...full,delegate:true});
  const seen={};
  const run=async({roleId,capabilities})=>{seen[roleId]=capabilities;return {ok:true,output:'checked'};};
  await runAgentTeam({plan:{members:['research','builder','reviewer'],mode:'parallel',concurrency:2},task:'t',config:{},agentProfiles,capabilities,run});
  for(const id of ['research','builder']) {
    assert.deepEqual([seen[id].writeFiles,seen[id].runCommands,seen[id].generateMedia],[false,false,false],`${id} does not write while overlapping`);
    assert.deepEqual([seen[id].readFiles,seen[id].network,seen[id].knowledgeMemory],[true,true,true]);
    assert.deepEqual([seen[id].mcpServers,seen[id].skills],[['playwright'],['project-planner']],`${id} keeps its MCP servers and skills`);
  }
  assert.equal(seen.reviewer.writeFiles,true,'the reviewer runs alone with its full set');
  await runAgentTeam({plan:{members:['research','reviewer'],mode:'parallel',concurrency:2},task:'t',config:{},agentProfiles,capabilities,run});
  assert.deepEqual([seen.research.writeFiles,seen.research.runCommands,seen.research.generateMedia],[true,true,true],'one researcher has nothing to overlap with');
});
test('cancellation stops queued roles and reaches running child',async()=>{
  const controller=new AbortController();let invoked=0;
  const team=await runAgentTeam({plan:{roles:['research','builder','reviewer'],concurrency:2},task:'fixture',config:{},signal:controller.signal,run:async({signal})=>{invoked++;controller.abort();assert.equal(signal.aborted,true);throw new Error('aborted');}});
  assert.equal(invoked,1);assert.equal(team.results.length,3);assert.ok(team.results.every(r=>r.cancelled));assert.equal(validateTeamPlan({roles:['builder','reviewer'],mode:'sequential',concurrency:2}).concurrency,1);
});
test('unknown usage or unknown prices never become zero cost',()=>{
 assert.equal(summarizeUsage([{}],{input:1,output:2,cached:0,cacheWrite:0}).estimatedCost,null);
 assert.equal(summarizeUsage([{usage:{input:1,output:2,cached:0,cacheWrite:0}}]).estimatedCost,null);
});
test('concurrent reading roles cannot inherit mutation tools or expand the parent whitelist', async () => {
  const allowed = ['file_read', 'bash', 'file_write', 'browser_click'];
  const seen = {};
  await runAgentTeam({plan:{roles:['research','builder','reviewer']},task:'fixture',config:{},allowedToolIds:allowed,
    run:async ({roleId,allowedToolIds}) => { seen[roleId] = allowedToolIds; return {ok:true,output:'checked'}; }});
  assert.deepEqual(seen.research,['file_read']);
  assert.deepEqual(seen.reviewer,['file_read']);
  assert.deepEqual(seen.builder,allowed);
  await runAgentTeam({plan:{roles:['research']},task:'fixture',config:{},allowedToolIds:[],
    run:async ({allowedToolIds}) => { assert.deepEqual(allowedToolIds,[]); return {ok:true,output:'checked'}; }});
});

test('serial team roles inherit one bound connection despite changing process defaults',async()=>{
 const previous=process.env.MELO_MODEL;const seen=[];
 try {
  const result=await runAgentTeam({plan:{roles:['builder','reviewer']},task:'fixture',config:{model:'selected-role-model',apiKey:'bound',modelResolvedForTurn:true},run:async({config})=>{
   seen.push(config.model);process.env.MELO_MODEL='other-request-model';assert.equal(config.apiKey,'bound');return {ok:true,output:'done'};
  }});assert.equal(result.ok,true);assert.deepEqual(seen,['selected-role-model','selected-role-model']);
 }finally{if(previous===undefined)delete process.env.MELO_MODEL;else process.env.MELO_MODEL=previous;}
});

const lead={id:'main',name:'Lead',instructions:'lead persona',model:'lead-model',capabilities:{delegate:true},collaboration:{canDelegate:true,delegateTargets:['scout','critic']}};
const handoffOutput=conclusion=>JSON.stringify({conclusion,evidence:[],changedFiles:['a.js'],unfinished:[]});
test('the lead writes the reply from member handoffs and its request is counted in team cost',async()=>{
 const calls=[];
 const team=await runAgentTeam({plan:{members:['scout','critic']},task:'compare',lead,config:{model:'m',modelPricing:{'lead-model':{input:1,output:1,cached:0,cacheWrite:0}}},
  run:async()=>({ok:true,output:handoffOutput('member finding')}),
  replyFn:async options=>{calls.push(options);options.onProviderResponse({requestedModel:'lead-model',usage:{input:10,output:5,cached:0,cacheWrite:0}});return 'Lead summary';}});
 assert.equal(calls.length,1);assert.equal(calls[0].model,'lead-model');assert.match(calls[0].systemPrompt,/lead persona/);
 assert.match(calls[0].messages[0].content,/member finding/);assert.equal(calls[0].nativeWebSearchEnabled,false);
 assert.equal(team.summary,'Lead summary');assert.equal(team.summaryReceipts.length,1);
 // Inside a conversation the turn has already resolved its model (the one picked for the conversation): the
 // lead's summary is that conversation's reply and uses it, not the lead Agent's own model (2026-11-10 audit).
 calls.length=0;
 await runAgentTeam({plan:{members:['scout']},task:'compare',lead,config:{model:'chat-pick',modelResolvedForTurn:true},run:async()=>({ok:true,output:handoffOutput('member finding')}),replyFn:async options=>{calls.push(options);return 'Lead summary';}});
 assert.equal(calls[0].model,'chat-pick');
});
test('a failed, JSON-shaped or cancelled summary falls back to a readable digest without raw JSON',async()=>{
 for(const replyFn of [async()=>{throw new Error('down');},async()=>'{"conclusion":"x"}']){
  const team=await runAgentTeam({plan:{members:['scout']},task:'t',lead,config:{},run:async()=>({ok:true,output:handoffOutput('found it')}),replyFn});
  assert.match(team.summary,/团队已完成/);assert.match(team.summary,/found it/);assert.match(team.summary,/a\.js/);assert.doesNotMatch(team.summary,/[{}]/);
 }
 const controller=new AbortController();let summaries=0;
 const team=await runAgentTeam({plan:{members:['scout']},task:'t',lead,config:{},signal:controller.signal,run:async()=>{controller.abort();throw new Error('stop');},replyFn:async()=>{summaries++;return 'x';}});
 assert.equal(summaries,0);assert.match(team.summary,/团队已停止/);
});
test('a lead without delegation or with an unchosen member starts no member',async()=>{
 let started=0;const run=async()=>{started++;return {ok:true,output:'x'};};
 await assert.rejects(runAgentTeam({plan:{members:['scout','builder']},task:'t',lead,config:{},run}),/builder/);
 await assert.rejects(runAgentTeam({plan:{members:['scout']},task:'t',lead:{...lead,collaboration:{...lead.collaboration,canDelegate:false}},config:{},run}),/未开启委派/);
 assert.equal(started,0);
});

test('each review-loop build round sees its own previous handoff and the review of it',async()=>{
 const seen=[];let builds=0;
 const team=await runAgentTeam({plan:{members:['builder','critic'],mode:'review-loop',maxRounds:2},task:'t',config:{},run:async({roleId,instructions})=>{
  seen.push([roleId,instructions]);
  if(roleId==='builder'){builds++;return {ok:true,output:JSON.stringify({conclusion:`build ${builds}`,evidence:[],changedFiles:[],unfinished:[]})};}
  return {ok:true,output:JSON.stringify({conclusion:'needs fix',evidence:[],changedFiles:[],unfinished:[],review:builds>1?'approve':'revise'})};
 }});
 assert.deepEqual(seen.map(([id])=>id),['builder','critic','builder','critic']);
 assert.equal(seen[0][1],'');assert.match(seen[2][1],/build 1/);assert.match(seen[2][1],/needs fix/);
 // The second review settles the points of the first; nothing that had passed is reviewed again.
 assert.match(seen[1][1],/^前序交接记录/);assert.match(seen[3][1],/^下面是你上一轮的复核意见[^\n]*不再重看/);assert.match(seen[3][1],/needs fix/);assert.match(seen[3][1],/build 2/);
 assert.equal(team.accepted,true);assert.equal(team.ok,true);
});
test('a reviewer that breaks costs the team a note: the work is delivered and not done again',async()=>{
 const ran=[], long='完整结果。'.repeat(300);
 const team=await runAgentTeam({plan:{members:['builder','critic'],mode:'review-loop',maxRounds:3},task:'t',config:{},run:async({roleId})=>{
  ran.push(roleId);if(roleId==='critic')throw new Error('connection lost');return {ok:true,output:handoffOutput(long)};}});
 assert.deepEqual(ran,['builder','critic']);assert.equal(team.accepted,false);assert.equal(team.ok,false);
 assert.match(team.summary,/^复核没有完成，实施结果未经复核。/);assert.ok(team.summary.includes(long),'the result is not shortened');
});
test('the team token budget stops later members from starting',async()=>{
 let started=0;
 const team=await runAgentTeam({plan:{members:['scout','builder','critic'],maxTokens:10000},task:'t',config:{},run:async({onProviderResponse})=>{started++;onProviderResponse({requestedModel:'m',usage:{input:9000,output:2000,cached:0,cacheWrite:0}});return {ok:true,output:'x'};}});
 assert.equal(started,1);assert.equal(team.budgetExceeded,true);assert.equal(team.ok,false);
 assert.deepEqual(team.results.map(r=>r.handoff?.status),['completed','budget-exceeded','budget-exceeded']);
 assert.match(team.summary,/总预算/);
});
// A member first takes the workspace lease, a real filesystem check that has no
// fixed number of ticks. Real time is the bound; these tests mock setTimeout.
async function until(ready){const end=performance.now()+30_000;while(!ready()&&performance.now()<end)await new Promise(r=>setImmediate(r));}
test('the team time budget cancels a running member and starts no more',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 let started=0,sawAbort=false;
 const pending=runAgentTeam({plan:{members:['scout','critic'],maxMinutes:1},task:'t',config:{},run:({signal})=>{started++;return new Promise(resolve=>signal.addEventListener('abort',()=>{sawAbort=true;resolve({ok:false,output:'stopped',meta:{aborted:true}});},{once:true}));}});
 // The first member may take the workspace lease first (a real filesystem check); wait until it runs.
 await until(()=>started>0);
 t.mock.timers.tick(60000);
 const team=await pending;
 assert.equal(started,1);assert.equal(sawAbort,true);assert.equal(team.budgetExceeded,true);assert.equal(team.cancelled,false);
 assert.equal(team.results[1].handoff.status,'budget-exceeded');
});

test('the original team deadline covers summary and ignores late text and receipts',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 let summaries=0, summarySignal, release;
 const pending=runAgentTeam({plan:{members:['scout'],maxMinutes:1},task:'t',lead,config:{},
  run:async()=>({ok:true,output:handoffOutput('verified finding')}),
  replyFn:options=>{summaries++;summarySignal=options.signal;return new Promise(resolve=>{release=()=>{options.onProviderResponse({usage:{input:5,output:5}});resolve('Late success');};});}});
 // The member holds the workspace lease (real realpath I/O) before the summary starts.
 await until(()=>summaries>0);
 assert.equal(summaries,1);t.mock.timers.tick(60001);
 const team=await pending;
 assert.equal(summarySignal.aborted,true);assert.equal(team.cancelled,false);
 // Every member had finished: only the lead's own wording is missing. This used to be reported as an incomplete team.
 assert.equal(team.budgetExceeded,false);assert.equal(team.ok,true);
 assert.match(team.summary,/^团队已完成。/);assert.match(team.summary,/verified finding/);
 release();await new Promise(r=>setImmediate(r));
 assert.equal(team.summaryReceipts.length,0);assert.doesNotMatch(team.summary,/Late success/);
});
test('stopping during summary cancels it and never reports a successful team',async()=>{
 const controller=new AbortController();let summaries=0,sawAbort=false;
 const pending=runAgentTeam({plan:{members:['scout']},task:'t',lead,config:{},signal:controller.signal,
  run:async()=>({ok:true,output:handoffOutput('finding')}),
  replyFn:({signal})=>{summaries++;return new Promise(resolve=>signal.addEventListener('abort',()=>{sawAbort=true;resolve('Should be discarded');},{once:true}));}});
 await until(()=>summaries>0);
 controller.abort();const team=await pending;
 assert.equal(summaries,1);assert.equal(sawAbort,true);assert.equal(team.cancelled,true);assert.equal(team.ok,false);assert.match(team.summary,/团队已停止/);
});
test('the final member exhausting the token budget also prevents a summary request',async()=>{
 let summaries=0;
 const team=await runAgentTeam({plan:{members:['scout'],maxTokens:10000},task:'t',lead,config:{},
  run:async({onProviderResponse})=>{onProviderResponse({usage:{input:10000,output:1}});return {ok:true,output:'finding'};},
  replyFn:async()=>{summaries++;return 'summary';}});
 assert.equal(summaries,0);assert.equal(team.budgetExceeded,false);assert.equal(team.ok,true);assert.match(team.summary,/^团队已完成。[\s\S]*finding/);
});
// Bug audit 2026-10-18 T8: a plan's maxMinutes/maxTokens used to be silently
// capped by the parent turn's 20 min / 400k defaults. A top-level turn now
// grows to the plan; a team inside a member stays capped and says so.
test('T8: a team plan extends a top-level turn budget; inside a child pool it is capped and a pipeline event reports it',async()=>{
 const {createRequestContext}=await import('../runtime/requestContext.js');const {runWithRequestContext}=await import('../runtime/requestScope.js');
 const {createRunBudget,narrowBudget,remainingMs}=await import('../runtime/runBudget.js');
 let now=1_000_000;const clock=()=>now;
 const root=createRunBudget({now:clock,overrides:{deadlineMs:20*60_000,maxInputTokens:400_000}});
 const events=[];let memberRemaining=null;
 const run=async()=>{const {currentRequestContext}=await import('../runtime/requestScope.js');memberRemaining={ms:remainingMs(currentRequestContext().budget),tokens:currentRequestContext().budget.maxInputTokens};return {ok:true,output:'x'};};
 await runWithRequestContext(createRequestContext({budget:root}),()=>runAgentTeam({plan:{members:['research'],maxMinutes:60,maxTokens:2_000_000},task:'t',config:{},run,sseEmitter:(type,event)=>events.push({type,event})}));
 assert.equal(remainingMs(root),60*60_000,'the top-level turn now has the plan\'s 60 minutes');
 assert.equal(root.maxInputTokens,2_000_000,'and the plan\'s token pool');
 assert.ok(memberRemaining.ms<=60*60_000&&memberRemaining.ms>0,'the member budget stays within the team budget (its own timeoutMs applies)');
 assert.equal(memberRemaining.tokens,2_000_000,'the member token pool follows the extended team pool');
 assert.equal(events.some(e=>e.type==='execution_event'&&e.event.id==='team:budget-capped'),false,'nothing was capped');
 // Inside a member (child pool) the plan cannot widen the pool: capped, and reported.
 const child=narrowBudget(root,{deadlineMs:5*60_000,maxInputTokens:50_000});
 const capped=[];memberRemaining=null;
 await runWithRequestContext(createRequestContext({budget:child}),()=>runAgentTeam({plan:{members:['research'],maxMinutes:60,maxTokens:2_000_000},task:'t',config:{},run,sseEmitter:(type,event)=>capped.push({type,event})}));
 assert.ok(memberRemaining.ms<=5*60_000,'member budgets stay ≤ the team (child) budget');
 assert.equal(memberRemaining.tokens,50_000);
 const notice=capped.find(e=>e.type==='execution_event'&&e.event.id==='team:budget-capped');
 assert.ok(notice,'the cap is surfaced as a pipeline event');
 assert.match(runtimeStageOutput(notice.event,'zh'),/60 分钟 \/ 2000000 token/);
 assert.match(runtimeStageOutput(notice.event,'zh'),/约 5 分钟 \/ 50000 token/);
 assert.equal(remainingMs(root),60*60_000,'the root was not touched by the child team');
});

test('team members keep their pinned reply language and request errors remain isolated', async () => {
  const {normalizeAgentProfile}=await import('../state/agentProfiles.js');
  const {serverText}=await import('../shared/serverText.js');
  const {normalizeCapabilities}=await import('../domain/agent/capabilities.js');
  const capabilities=normalizeCapabilities({readFiles:true,network:true,delegate:true});
  const agentProfiles=Object.fromEntries([['research','ja'],['builder','ko']].map(([id,replyLanguage])=>[id,{...normalizeAgentProfile(id,{}),replyLanguage,capabilities}]));
  const seen={};
  await runAgentTeam({plan:{members:['research','builder'],mode:'parallel',concurrency:2},task:'Please read these sources',config:{replyLanguage:'en'},agentProfiles,capabilities,
    run:async({roleId,config})=>{await new Promise(resolve=>setImmediate(resolve));seen[roleId]=[config.replyLanguage,serverText('noActiveReply')];return {ok:true,output:'done'};}});
  assert.deepEqual(seen.research,['ja','この会話には処理中の回答がありません。']);
  assert.deepEqual(seen.builder,['ko','이 대화에는 진행 중인 답변이 없습니다.']);
});

// 2026-11-07: retired built-in lanes stay stored but can no longer be team members, even in an old saved plan.
test('a retired built-in lane cannot join a team, even when an old plan lists it',async()=>{
 let started=0;const run=async()=>{started++;return {ok:true,output:'x'};};
 const old={...lead,collaboration:{...lead.collaboration,delegateTargets:['research','scout']}};
 await assert.rejects(runAgentTeam({plan:{members:['research','scout']},task:'t',lead:old,config:{},run}),/research/);
 assert.equal(started,0);
});

test('team summary reserves the remaining plan allowance and reconciles input and output', async () => {
  const {currentRequestContext} = await import('../runtime/requestScope.js');
  const {recordUsage, chargedInputTokens} = await import('../runtime/runBudget.js');
  for (const [before,input,output,expectedCalls,cached=0] of [
    [29999,500,100,0], [30000,500,100,0], [10000,500,100,1],
    [20000,9990,120,1], [20000,9990,120,1,9000],
  ]) {
    let pool, calls=0;
    const result=await runAgentTeam({plan:{members:['scout'],maxTokens:30000},task:'compare',lead,config:{model:'fixture'},
      run:async({onProviderResponse})=>{
        const budget=currentRequestContext().budget;
        pool=budget.parent;
        recordUsage(budget,{providerCalls:1,inputTokens:before-1000,outputTokens:1000});
        onProviderResponse({requestedModel:'fixture',usage:{input:before-1000,output:1000,cached:0,cacheWrite:0}});
        return {ok:true,output:'member finding'};
      },
      replyFn:async options=>{
        calls++;
        options.onProviderResponse({requestedModel:'fixture',usage:{input,output,cached,cacheWrite:0}});
        return 'Lead summary';
      }});
    assert.equal(calls,expectedCalls);
    assert.equal(result.usage.input+result.usage.output,before+calls*(input+output));
    const charged = chargedInputTokens({usage:{input,cached}});
    assert.equal(pool.used.inputTokens+pool.used.outputTokens,before+calls*(charged+output));
    assert.equal(pool.pendingInput||0,0);
    assert.equal(pool.pendingOutput||0,0);
    // The member had finished. A summary that used up the rest of the allowance, or one that no longer fitted, takes nothing back.
    assert.equal(result.budgetExceeded,false);
    assert.equal(result.ok,true);
    assert.match(result.summary,calls?/^Lead summary$/:/member finding/);
  }
});

test('review cannot accept unfinished work based on a contradictory approval', async () => {
  for (const unresolved of ['maker','critic']) {
    const team=await runAgentTeam({plan:{members:['maker','critic'],mode:'review-loop',maxRounds:1},task:'fixture',config:{},
      run:async({roleId})=>({ok:true,output:JSON.stringify({status:'completed',conclusion:'draft',review:roleId==='critic'?'approve':null,unfinished:roleId===unresolved?['Missing test']:[]})})});
    assert.equal(team.accepted,false);
    assert.equal(team.ok,false);
    assert.match(team.summary,/Missing test/);
  }
});

test('a repaired review round retires an old limit for continuation while preserving the history', async()=>{
  let builds = 0;
  const team = await runAgentTeam({plan:{members:['maker','critic'],mode:'review-loop',maxRounds:2},task:'fixture',config:{},recoverPartials:true,
    run:async({roleId})=>{
      if(roleId==='maker'&&++builds===1)return {ok:false,output:'partial',meta:{completion:{version:1,outcome:'partial',reason:'LIMIT_DELIVERED'}}};
      return {ok:true,output:JSON.stringify({conclusion:'result',review:builds===2?'approve':'revise',unfinished:[]})};
    }});
  assert.equal(team.results.length,4);
  assert.equal(team.accepted,true);
  assert.equal(team.needsContinuation,false);
});

test('valid user-facing links survive summary fallback while a fenced JSON handoff does not',async()=>{
  const run = async()=>({ok:true,output:handoffOutput('a finding')});
  const summarize = text=>runAgentTeam({plan:{members:['scout']},task:'link please',lead,config:{},run,replyFn:async()=>text});
  const markdown = '[Source](https://fixture.invalid) — dates and prices.';
  assert.equal((await summarize(markdown)).summary,markdown);
  const fenced = String.fromCharCode(96).repeat(3);
  assert.match((await summarize(fenced+'json\n{"conclusion":"raw"}\n'+fenced)).summary,/a finding/);
});

test('malformed team membership or stale self-assignment cannot trigger member work', async () => {
  assert.throws(()=>validateTeamPlan({members:'abc'}));
  let runs=0;
  await assert.rejects(runAgentTeam({plan:{members:['main']},task:'fixture',config:{},
    lead:{...lead,collaboration:{...lead.collaboration,delegateTargets:['main']}},
    run:async()=>{runs++;return {ok:true,output:'done'};},replyFn:async()=>''}),{code:'DELEGATION_DENIED'});
  assert.equal(runs,0);
});

test('a running team observes network revocation in the current actor and the next member',async()=>{
  const {createRequestContext}=await import('../runtime/requestContext.js');
  const {currentRequestContext,runWithRequestContext}=await import('../runtime/requestScope.js');
  const {requestAllowsTool}=await import('../../shared/agent/retrieval/requestPolicy.js');
  const {beginSupplements,addSupplement,supplementPolicy,endSupplements,readSupplements}=await import('../services/chat/supplements.js');
  const {limitsReader}=await import('../testSupport/messageReading.js');
  const chatId='live-policy';
  const context=createRequestContext({chatId,requestId:'live-team'});
  const run=beginSupplements(chatId,context,'search');
  readSupplements(chatId,context,limitsReader({'不要联网':['noNetwork']}));
  const seen=[];
  try {
    const policy=supplementPolicy(chatId,{},context);
    await runWithRequestContext({...context,requestToolPolicy:policy},()=>runAgentTeam({
      chatId,plan:{roles:['research','scout'],concurrency:1},task:'fixture',config:{model:'fixture'},
      allowedToolIds:['web_search','file_read'],run:async({allowedToolIds})=>{
        const canSearch=()=>requestAllowsTool('web_search',currentRequestContext().requestToolPolicy);
        seen.push([canSearch(),allowedToolIds.includes('web_search')]);
        if(seen.length===1){
          assert.ok(addSupplement(chatId,'不要联网',{requestId:'live-team',supplementId:'stop'}));
          await Promise.all(run.readings.values());
          seen.push([canSearch(),requestAllowsTool('native_web_search',policy)]);
        }
        return {ok:true,output:'recorded'};
      },
    }));
    assert.deepEqual(seen,[[true,true],[false,false],[false,false]]);
    assert.equal(run.used.length,0);
  } finally {endSupplements(chatId,run);}
});

test('team cached input discounts cannot fund another request beyond the raw total',async()=>{
  const {currentRequestContext}=await import('../runtime/requestScope.js');
  const {reserveDelivery,memberTokenLimit}=await import('../runtime/runBudget.js');
  const {budgetedMemberReply}=await import('../runtime/memberReply.js');
  const {estimateTextTokens,estimateMessagesTokens}=await import('../memory/tokenEstimate.js');
  const messages=[{role:'user',content:'中'.repeat(6000)}];
  const input=estimateMessagesTokens(messages)+Math.ceil(estimateTextTokens('[]')*4/3)+32;
  let raw=0, budget, stopped;
  await runAgentTeam({plan:{members:['scout'],maxTokens:30000},task:'fixture',config:{model:'fixture'},
    run:async({onProviderResponse,maxTokens})=>{
      budget=reserveDelivery(memberTokenLimit(currentRequestContext().budget,maxTokens||32000));
      const reply=budgetedMemberReply(async options=>{
        options.onProviderResponse({requestedModel:'fixture',usage:{input,output:250,cached:input-100,cacheWrite:0}});
        raw+=input+250;
        return 'ok';
      },budget);
      try { for(let i=0;i<4;i++) await reply({messages,maxTokens:300,onProviderResponse}); }
      catch(error){stopped=error.code;}
      return {ok:true,output:'member result'};
    }});
  assert.ok(raw>0 && raw<=30000,'raw total '+raw);
  assert.equal(stopped,'BUDGET_EXHAUSTED');
  assert.equal(budget.used.rawInputTokens+budget.used.outputTokens,raw);
  assert.ok(budget.used.inputTokens<budget.used.rawInputTokens);
});
