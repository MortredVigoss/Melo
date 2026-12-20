import { evaluateJSON } from './index.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { budgetPolicy, usageBudget, usageMeters, meterCost } from './usageBudget.js';
const now = Date.UTC(2026,11,5,12), policy = { currency:'CNY', reserve:{tokens:10}, prices:{'*':{meters:[{metric:'requests',price:2,per:1}]}}, limits:[{period:'day',metric:'cost',max:3}] };
const reserve = (state, extra={})=>usageBudget({action:'reserve', state, policy, connection:'future-provider', model:'unreleased-model', task:'task', id:'a', now, ...extra});
test('arbitrary providers/models use configured units; pending siblings cannot oversell',()=>{
  const state = reserve();
  assert.throws(()=>reserve(state,{id:'b'}),{code:'BUDGET_EXCEEDED'});
  const settled = usageBudget({action:'settle',state,policy,id:'a',now,status:'completed'});
  assert.equal(settled.entries[0].cost,2);
  assert.deepEqual(usageBudget({action:'settle',state:settled,policy,id:'a',now}),settled);
  assert.throws(()=>reserve(settled),{code:'BUDGET_DUPLICATE'});
});
test('missing usage after cancellation is unknown and blocks token budget',()=>{
  const p = {...policy,limits:[{period:'day',metric:'tokens',max:20}]};
  const pending=reserve(undefined,{policy:p});
  const failed=usageBudget({action:'settle',state:pending,policy:p,id:'a',now,status:'cancelled'});
  assert.throws(()=>reserve(failed,{policy:p,id:'b'}),{code:'BUDGET_UNKNOWN'});
  assert.equal(failed.entries[0].quantities.tokens,undefined);
});
test('historical price snapshot and currencies are never silently converted',()=>{
  const state=reserve();
  const changed={...policy,prices:{'*':{meters:[{metric:'requests',price:99,per:1}]}}};
  assert.equal(usageBudget({action:'settle',state,policy:changed,id:'a',now}).entries[0].cost,2);
  assert.throws(()=>reserve(state,{id:'b',policy:{...policy,currency:'USD'}}),{code:'BUDGET_UNKNOWN'});
});
test('local calendar resets; task cap does not reset at midnight',()=>{
  const state=reserve();
  assert.equal(reserve(state,{id:'b',now:now+86400000}).entries.length,2);
  assert.throws(()=>reserve(state,{id:'b',now:now+86400000,policy:{...policy,limits:[{period:'task',metric:'cost',max:3}]}}),{code:'BUDGET_EXCEEDED'});
  const tz={...policy,timeZone:'Australia/Melbourne'};
  const first=reserve(undefined,{policy:tz,now:Date.UTC(2026,11,5,12,59)});
  assert.equal(reserve(first,{policy:tz,id:'b',now:Date.UTC(2026,11,5,13,1)}).entries.length,2);
});
test('zero means blocked, unknown price is not zero; invalid settings reject',()=>{
  assert.throws(()=>reserve(undefined,{policy:{limits:[{period:'day',metric:'requests',max:0}]}}),{code:'BUDGET_EXCEEDED'});
  assert.throws(()=>reserve(undefined,{policy:{limits:policy.limits}}),{code:'BUDGET_UNKNOWN'});
  for(const p of [{warning:2},{timeZone:'fake'},{prices:{x:{meters:[{metric:'x',price:-1,per:1}]}}},{limits:[...policy.limits,...policy.limits]}]) assert.throws(()=>budgetPolicy(p),{code:'BUDGET_CONFIG'});
});
test('cache units counted once, arbitrary duration/quantity meters stay unknown until received',()=>{
  assert.deepEqual(usageMeters({input_tokens:5,output_tokens:3,cache_read_input_tokens:7,cache_creation_input_tokens:2}),{input:5,output:3,cached:7,cacheWrite:2,tokens:17});
  assert.deepEqual(usageMeters({prompt_tokens:10,completion_tokens:2,prompt_cache_hit_tokens:4}),{input:6,output:2,cached:4,cacheWrite:0,tokens:12});
  assert.deepEqual(usageMeters({input_tokens:1}),{});
  const price={meters:[{metric:'activeSeconds',price:1,per:60},{metric:'standbySeconds',price:0.1,per:60}]};
  assert.equal(meterCost(price,{activeSeconds:60}),null);
  assert.equal(meterCost(price,{activeSeconds:60,standbySeconds:60}),1.1);
});

test('confirmed reconciliation preserves original and is scoped to a connection',()=>{
 const p={limits:[{period:'day',metric:'tokens',max:20}],reserve:{tokens:10}};
 const pending=reserve(undefined,{policy:p});
 const failed=usageBudget({action:'settle',state:pending,policy:p,id:'a',now,status:'cancelled'});
 const input={action:'reconcile',state:failed,policy:p,id:'a',connection:'future-provider',now,cost:0.5,quantities:{tokens:5}};
 assert.throws(()=>usageBudget(input),{code:'BUDGET_RECONCILE'});
 assert.throws(()=>usageBudget({...input,confirmed:true,connection:'wrong'}),{code:'BUDGET_RECONCILE'});
 const fixed=usageBudget({...input,policy:{...p,currency:'CNY'},confirmed:true});
 assert.equal(fixed.entries[0].currency,'CNY');assert.equal(fixed.entries[0].original.currency,'USD');
 assert.equal(fixed.entries[0].original.status,'cancelled');assert.equal(fixed.entries[0].original.cost,null);
 assert.equal(reserve(fixed,{policy:p,id:'b'}).entries.length,2);
});

test('local journals can exceed the model envelope without widening model/tool requests',()=>{
 const padding='x'.repeat(2_000_001);
 assert.equal(JSON.parse(evaluateJSON(JSON.stringify({version:1,op:'usageBudget',action:'policy',padding}))).ok,true);
 assert.equal(JSON.parse(evaluateJSON(JSON.stringify({version:1,op:'hello',padding}))).error.code,'INPUT_LIMIT');
});

test('partial token prices cannot turn output or cache usage into free work',()=>{
 const price={meters:[{metric:'input',price:1,per:1e6}]};
 assert.equal(meterCost(price,{input:100,output:100,cached:0,cacheWrite:0}),null);
 assert.equal(meterCost(price,{input:100,output:0,cached:1,cacheWrite:0}),null);
 assert.equal(meterCost(price,{input:100,output:0,cached:0,cacheWrite:0}),0.0001);
 assert.equal(meterCost({meters:[{metric:'requests',price:1,per:1}]},{requests:1,input:100}),1);
});

test('admission folds disjoint pages like one ledger, including unknown and task limits',()=>{
  const p={limits:[{period:'day',metric:'tokens',max:40},{period:'task',metric:'requests',max:3}],reserve:{tokens:10},timeZone:'Australia/Melbourne'};
  const args={connection:'future-provider',task:'task',now,policy:p};
  const a=reserve(undefined,{policy:p}), b=reserve(undefined,{policy:p,id:'b'});
  const combined={version:1,entries:[...a.entries,...b.entries]};
  const priorLimits=usageBudget({...args,action:'limits',state:a}).limits;
  const page=usageBudget({...args,action:'summary',state:b,priorLimits});
  assert.deepEqual(page.limits,usageBudget({...args,action:'summary',state:combined}).limits);
  assert.equal(page.limits[0].used,20);
  const full=reserve(b,{id:'c',policy:p,priorLimits});
  assert.throws(()=>reserve(full,{id:'d',policy:p,priorLimits}),{code:'BUDGET_EXCEEDED'});
  assert.throws(()=>reserve(b,{id:'c',policy:p,priorLimits:[]}),{code:'BUDGET_LEDGER'});
  const cancelled=usageBudget({...args,action:'settle',id:'a',state:a,status:'cancelled'});
  const unknown=usageBudget({...args,action:'limits',state:cancelled}).limits;
  assert.throws(()=>reserve(b,{id:'c',policy:p,priorLimits:unknown}),{code:'BUDGET_UNKNOWN'});
  assert.equal(a.entries[0].status,'pending');
});

test('unknown token quantities block even for a priced call outside the last 100 records',()=>{
  const p={...policy,limits:[{period:'month',metric:'tokens',max:5000}]};
  const args={connection:'future-provider',task:'task',now,policy:p};
  const failed=usageBudget({...args,action:'settle',id:'a',state:reserve(undefined,{policy:p}),status:'failed'});
  assert.equal(failed.entries[0].cost,2);
  const state={version:1,entries:[...failed.entries,...Array.from({length:110},(_,i)=>({...failed.entries[0],id:'ok'+i,quantities:{requests:1,tokens:1}}))]};
  const summary=usageBudget({...args,action:'summary',state});
  assert.equal(summary.recent.length,100);
  assert.equal(summary.recent.some(r=>r.id==='a'),false);
  assert.equal(summary.unknown,0);
  assert.equal(summary.limits[0].unknown,1);
  assert.deepEqual(summary.corrections.map(r=>[r.id,r.missing]),[['a',['tokens']]]);
  assert.throws(()=>reserve(state,{id:'retry',policy:p}),{code:'BUDGET_UNKNOWN'});
  const correction={...args,action:'reconcile',state,id:'a',cost:2,confirmed:true};
  assert.throws(()=>usageBudget({...correction,quantities:{}}),{code:'BUDGET_RECONCILE'});
  const fixed=usageBudget({...correction,quantities:{tokens:21}});
  assert.equal(usageBudget({...args,action:'summary',state:fixed}).corrections.length,0);
  assert.equal(reserve(fixed,{id:'retry',policy:p}).entries.at(-1).status,'pending');
});

test('no-limit admission skips calendar aggregation but keeps the request and duplicate guard',()=>{
  const row = {id:'old',connection:'future-provider',get at(){throw new Error('unexpected reporting pass');}};
  const state={version:1,entries:[row]};
  const updated=reserve(state,{policy:{}});
  assert.equal(updated.entries.length,2);
  assert.equal(state.entries.length,1);
  assert.throws(()=>reserve(updated,{policy:{}}),{code:'BUDGET_DUPLICATE'});
});

test('calendar windows are scoped to connection and local date even through DST and a new month',()=>{
  const n=Date.UTC(2026,10,30,13,0), p={limits:[{period:'month',metric:'requests',max:1}],timeZone:'Australia/Melbourne'};
  const first=reserve(undefined,{policy:p,now:n-1});
  assert.throws(()=>reserve(first,{id:'b',policy:{...p,timeZone:'UTC'},now:n}),{code:'BUDGET_EXCEEDED'});
  assert.equal(reserve(first,{id:'b',policy:p,now:n}).entries.length,2);
  assert.equal(reserve(first,{id:'c',policy:p,connection:'independent',now:n-1}).entries.length,2);
  const summer=Date.UTC(2026,9,3,16,0);
  const daily={...p,limits:[{period:'day',metric:'requests',max:1}]};
  const before=reserve(undefined,{policy:daily,now:summer-1});
  assert.throws(()=>reserve(before,{id:'b',policy:daily,now:summer}),{code:'BUDGET_EXCEEDED'});
});

test('settlement rejects ambiguous identities and changed connection without modifying either hold',()=>{
  const first=reserve();
  const state=reserve(first,{id:'b',connection:'second-provider'});
  const pay=(ledger,connection)=>usageBudget({action:'settle',state:ledger,policy,id:'a',now,connection,status:'completed'});
  assert.throws(()=>pay(state,'second-provider'),{code:'BUDGET_REQUEST'});
  assert.throws(()=>pay({...state,entries:[...state.entries,first.entries[0]]},'future-provider'),{code:'BUDGET_LEDGER'});
  const settled=pay(state,'future-provider');
  assert.equal(settled.entries[0].status,'completed');
  assert.deepEqual(pay(settled,'future-provider'),settled);
  assert.deepEqual(settled.entries[1],state.entries[1]);
  assert.ok(state.entries.every(row=>row.status==='pending'));
});

test('a confirmed manual correction cannot choose between duplicate request identities',()=>{
  const pending=reserve();
  const state={...pending,entries:[pending.entries[0],{...pending.entries[0]}]};
  assert.throws(()=>usageBudget({action:'reconcile',id:'a',state,policy,connection:'future-provider',confirmed:true,
    now,cost:1,quantities:{tokens:1}}),{code:'BUDGET_LEDGER'});
  assert.ok(state.entries.every(row=>row.status==='pending'));
});
