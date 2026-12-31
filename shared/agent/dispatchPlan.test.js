import test from 'node:test';
import assert from 'node:assert/strict';
import {evaluate} from './index.js';
import {startTurn,advanceTurn} from './turn.js';
import {ASK_USER_NAME} from './askUser.js';
import {TASK_PROGRESS_NAME} from './taskEvaluation.js';
import {ROUTE_NAME} from './internalRouting.js';

const start = (n=2) => startTurn({runId:'run',turnId:'turn',allowedTools:['read','write'],hostToolSchemas:true,now:0,limits:{rounds:n,timeoutMs:5000,finalReport:true}});
const send = (s,type,fields={},now=s.lastNow+1) => advanceTurn(s,{type,...fields,runId:s.runId,turnId:s.turnId},now);
const value = (op,input) => {
  const result=evaluate({version:1,op,...input});
  assert.equal(result.ok,true,JSON.stringify(result.error));
  return result.value;
};
const decide=(state,stage,extra={})=>value('dispatchPlan',{state,facts:{stage,...extra}}).action;

test('independent round table includes ordering, ownership, deadline drain and budget stops',()=>{
  let count=0;
  for(let i=0;i<32;i++) {
    const [cancelled,member,checking,exhausted,limited]=[1,2,4,8,16].map(bit=>!!(i&bit));
    const expected=cancelled?'stop':member&&(limited||exhausted)?'handoff':exhausted?'deliver':checking?'review':limited?'deliver':'request';
    assert.equal(decide(start(limited?0:2),'round',{cancelled,member,checking,exhausted}),expected);
    count++;
  }
  assert.equal(count,32);
  const pending=send(start(),'request');
  assert.equal(decide(pending,'round'),'wait');
  const batch=send(pending,'calls',{calls:[{id:'r',name:'read'},{id:'w',name:'write'}]});
  assert.equal(decide(batch,'round'),'collect');
  const partial=send(batch,'result',{callId:'w',ok:true},5000);
  assert.deepEqual(value('dispatchView',{state:partial}).permits,[]);
  assert.equal(decide(partial,'round'),'collect');
  const ended=send(partial,'result',{callId:'r',ok:false});
  assert.equal(decide(ended,'round'),'stop');
  assert.equal(decide(ended,'round',{member:true}),'handoff');
});

test('control batches route only after projection and never execute alongside a question',()=>{
  const state=send(start(),'request');
  for(const [names,expected] of [[[],'candidate'],[[ROUTE_NAME],'delegate'],[[TASK_PROGRESS_NAME],'progress'],
    [[ASK_USER_NAME],'ask'],[[ASK_USER_NAME,'read'],'refuseBatch'],[['read',ASK_USER_NAME],'refuseBatch'],[['read'],'tools']]){
    const input={names,ask:true,progress:true,route:true};
    assert.equal(decide(state,'reply',input),expected);
    assert.equal(decide(state,'reply',{...input,changed:true}),'supersede');
    assert.equal(decide(state,'reply',{...input,checking:true}),'verdict');
  }
  assert.equal(decide(state,'reply',{names:[ROUTE_NAME,ROUTE_NAME],route:true}),'tools');
  assert.equal(decide(state,'reply',{names:[ROUTE_NAME,ROUTE_NAME],route:true,parallelRoutes:true}),'delegate');
  assert.equal(decide(state,'reply',{names:[ASK_USER_NAME],ask:true,member:true}),'tools');
  assert.equal(decide(state,'candidate',{checking:true,repair:true}),'review');
  assert.equal(decide(state,'candidate',{repair:true}),'repair');
  assert.equal(decide(state,'verdict',{continueReview:true}),'repair');
  assert.equal(decide(state,'verdict',{continueReview:false}),'complete');
  assert.equal(decide(start(),'reply',{names:[]}),'stop');
});

test('resuming an old cursor preserves evidence, never the old authority or uncertain effects as fresh work',()=>{
  const s=send(start(),'inherit-effects',{successfulEffects:['done'],uncertainEffects:['unknown']});
  const current=value('dispatchCheckpoint',{state:s});
  for(const saved of [current,{...current,permitted:['x'],allowedTools:['system'],turnId:'other',deadline:1e15}]){
    const fresh={...start(),turnId:'fresh'};
    const {state,control}=value('restoreDispatch',{state:fresh,saved});
    assert.equal(state.turnId,'fresh');
    assert.equal(state.deadline,fresh.deadline);
    assert.deepEqual(state.allowedTools,fresh.allowedTools);
    assert.deepEqual(control.permits,[]);
    assert.deepEqual(state.uncertainEffects,['unknown']);
    assert.deepEqual(state.successfulEffects,['done']);
  }
  for(const saved of [{rounds:-1},{scheduleVersion:99},{uncertainEffects:[null]}])
    assert.equal(evaluate({version:1,op:'restoreDispatch',state:start(),saved}).ok,false);
  const replay=value('restoreDispatch',{state:start(),saved:{errors:1,rounds:1}});
  assert.equal(replay.control.left,1);
});

test('replay the same control decisions in ESM and both packaged cores, without dispatching effects',async()=>{
  const {readFileSync}=await import('node:fs');
  const {runInNewContext}=await import('node:vm');
  const hosts=[evaluate];
  for(const path of ['./dist/agent-core.js','../../ios/Melo/AgentCore/agent-core.js']){
    const core=runInNewContext(readFileSync(new URL(path,import.meta.url),'utf8')+'\nMeloAgent.evaluate',{}, {timeout:3000});
    hosts.push(input=>JSON.parse(core(JSON.stringify(input))));
  }
  for(const host of hosts){
    const invoke=(op,data)=>{
      const r=host({version:1,op,...data});
      assert.equal(r.ok,true,JSON.stringify(r.error));
      return r.value;
    };
    for(const limit of [1,2,3,5])for(const reversed of [false,true])for(const expiry of [false,true]){
      const owner={runId:'owner',turnId:'task'};
      let current=invoke('tracedStart',{turn:{...owner,now:0,allowedTools:['read','write'],limits:{rounds:limit,timeoutMs:1000},hostToolSchemas:true}});
      const action=facts=>invoke('dispatchPlan',{control:current.control,facts}).action;
      const event=(type,fields,now)=>{current=invoke('tracedAdvance',{state:current.state,event:{...owner,type,...fields},now})};
      assert.equal(action({stage:'round'}),'request');
      event('request',{},1);
      const calls=[{id:'one',name:'read',effect:'read'},{id:'two',name:'write',effect:'write'},{id:'three',name:'unavailable'}];
      if(reversed) calls.reverse();
      assert.equal(action({stage:'reply',names:calls.map(c=>c.name)}),'tools');
      event('calls',{calls},2);
      for (const [i,call] of calls.entries()) {
        const expected=expiry && i ? [] : calls.slice(i).filter(c=>c.id!=='three').map(c=>c.id);
        assert.deepEqual(current.control.permits,expected);
        assert.equal(action({stage:'round'}),'collect');
        event('result',{callId:call.id,ok:call.id!=='three',executionStarted:call.id!=='three'},(expiry?1000:3)+i);
      }
      assert.equal(action({stage:'round'}),expiry?'stop':limit===1?'deliver':'request');
      assert.deepEqual(current.control.permits,[]);
      const duplicate=now=>host({version:1,op:'tracedAdvance',state:current.state,event:{...owner,type:'result',callId:'two',ok:true},now});
      assert.equal(duplicate(current.state.lastNow+1).ok,false);
      const expired=duplicate(1100);
      if (expired.ok) {
        assert.equal(expired.value.state.status,'blocked');
        assert.equal(expired.value.state.reason,'DEADLINE_EXCEEDED');
        assert.deepEqual(expired.value.control.permits,[]);
      } else assert.equal(expired.error.code,'TURN_CLOSED');
    }
  }
});

test('shadow the original reply selection with mixed batches, member and tool availability permutations',()=>{
  const state=send(start(),'request');
  const kinds=[ASK_USER_NAME,ROUTE_NAME,TASK_PROGRESS_NAME,'declared-tool'];
  const batches=[[],...kinds.map(n=>[n]),...kinds.flatMap(a=>kinds.map(b=>[a,b]))];
  let checked=0;
  for(const names of batches) for(let mask=0;mask<64;mask++){
    const [ask,progress,route,parallelRoutes,member,rejected]=[1,2,4,8,16,32].map(v=>!!(mask&v));
    const facts={names,ask,progress,route,parallelRoutes,member,rejected};
    let expected='tools';
    if (!names.length) expected=member?'handoff':'candidate';
    else if(names.length>1 && names.includes(ASK_USER_NAME)) expected='refuseBatch';
    else if(!member && !rejected) {
      if(ask && names.length===1 && names.includes(ASK_USER_NAME)) expected='ask';
      if(progress && names.length===1 && names.includes(TASK_PROGRESS_NAME)) expected='progress';
      const routes=names.filter(v=>v===ROUTE_NAME).length;
      if(route && routes===names.length && (routes===1 || parallelRoutes)) expected='delegate';
    }
    assert.equal(decide(state,'reply',facts),expected);
    checked++;
  }
  assert.equal(checked,1344);
});

test('journal write-ahead blocks uncertain recovery, safe prefixes restore only settled evidence and failure counts',()=>{
  const calls=['a','b','c'].map(id=>({id,name:'write',effect:'write',fingerprint:'hash-'+id}));
  const batch=send(send(start(4),'request'),'calls',{calls});
  assert.equal(evaluate({version:1,op:'dispatchCheckpoint',state:batch}).ok,false);
  const save=(state,inFlight)=>value('dispatchCheckpoint',{state,journal:{inFlight}});
  const resume=saved=>evaluate({version:1,op:'restoreDispatch',state:start(4),saved});
  assert.equal(resume(save(batch,true)).ok,false);
  const first=send(batch,'result',{callId:'a',ok:true});
  const partial=send(first,'result',{callId:'b',ok:false,code:'REFUSED',executionStarted:false});
  const saved=save(partial,false);
  assert.equal(saved.boundary.settled,2);
  assert.equal(saved.boundary.pending,1);
  assert.equal(saved.failures.length,1);
  const restored=resume(saved);
  assert.equal(restored.ok,true);
  assert.deepEqual(restored.value.control.permits,[]);
  assert.deepEqual(restored.value.state.failures,partial.failures);
  const retry=send(send(restored.value.state,'request'),'calls',{calls:calls.map(c=>({...c,id:'reissue-'+c.id}))});
  assert.equal(retry.rejections['reissue-a'],'ALREADY_EXECUTED');
  assert.ok(retry.permitted.includes('reissue-c'));
  for (const patch of [{coreVersion:'future'}, {failures:[['id',{count:-1}]]},
    {boundary:{...saved.boundary,settled:5}},{boundary:{...saved.boundary,closed:true}}]) {
    assert.equal(resume({...saved,...patch}).ok,false);
  }
});

test('a model command cannot be reused after another event, on another turn, or for a different phase',()=>{
  const state=start();
  const request=value('dispatchPlan',{state,facts:{stage:'round'}});
  const accepted=send(state,'request',{command:request,kind:'tools'});
  assert.equal(accepted.awaitingModel,true);
  const later=send(accepted,'feedback');
  for(const [cursor,kind] of [[later,'tools'],[{...state,turnId:'other'},'tools'],[{...state,runId:'other'},'tools'],[state,'check']]) {
    assert.throws(()=>send(cursor,'request',{command:request,kind}),{code:'STALE_COMMAND'});
  }
  const review=value('dispatchPlan',{state:later,facts:{stage:'round',checking:true}});
  assert.equal(send(later,'request',{command:review,kind:'check'}).requestMode,'review');
  const saved=value('dispatchCheckpoint',{state:later});
  assert.equal(saved.boundary.sequence,later.sequence);
});
