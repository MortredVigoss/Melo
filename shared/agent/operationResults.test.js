import assert from 'node:assert/strict';
import test from 'node:test';
import { completionObservation, completionResult } from './completion.js';
import { goalCandidate, goalReply, goalSnapshot, startGoal } from './goal.js';
import { createCoreTurn } from '../../src/runtime/sharedAgentCore.js';

const proof={verified:true,readBack:true,fileVersion:'a'.repeat(64),bytes:16,verification:{method:'readback',sha256:'b'.repeat(64),bytes:16}};
function step(id,name,path,status,fields={}) {
  const done=status==='succeeded';
  return completionObservation({id,name,arguments:{path},ok:done,executed:done&&!fields.replayed,receipt:{operationId:id,outcome:status,...fields}})[0];
}
const read=step('read','file_read','A.txt','succeeded');
test('schema rejection before execution does not turn a corrected action into a partial delivery',()=>{
  const [bad]=completionObservation({id:'bad',name:'reminders_create',executed:false,ok:false,code:'INVALID_ARGS',receipt:{outcome:'refused'}});
  const [good]=completionObservation({id:'fixed',name:'reminders_create',executed:true,ok:true});
  const r=result([bad,good]);
  assert.equal(r.outcome,'completed');
  assert.deepEqual(r.evidenceIds,['fixed']);
});
const written=step('first','file_write','A.txt','succeeded',proof);
const refused=step('second','file_write','B.txt','refused');
const uncertain=step('slow','file_write','B.txt','uncertain');
function result(observations,extra={}) {
  const goal='Save the changes',reply='Done.\n[DONE: saved both]';
  const state=goalCandidate(startGoal(goal),{reply,observations,tools:['file_write']});
  const message=goalReply(state,reply,'en');
  const receipt=completionResult({goal,reply:message,observations,task:goalSnapshot(state),...extra});
  return {state,message,...receipt};
}

test('a read does not complete a refused save or prompt another dispatch',()=>{
  const r=result([read,refused]);
  assert.equal(r.state.phase,'finished');
  assert.equal(r.outcome,'partial');
  assert.equal(r.goalState,'unverified');
  assert.equal(r.effects.refused,1);
  assert.equal(r.effects.succeeded,0);
  assert.match(r.message,/Done\./);
  assert.doesNotMatch(r.message,/try again|retry/i);
});
test('a successful A and denied B stay partial in either order, including under a delivery deadline',()=>{
  for(const rows of [[written,refused],[refused,written],[written,read,refused]]){
    const r=result(rows);
    assert.equal(r.reason,'ACTIONS_PARTLY_RECORDED');
    assert.equal(r.outcome,'partial');
    assert.equal(r.goalState,'unverified');
    assert.deepEqual(r.evidenceIds,['first']);
    assert.equal(r.effects.verified,1);
    assert.match(r.message,/some|partial/i);
    assert.equal(result(rows,{terminalReason:'LIMIT_DELIVERED',task:{answerWritten:true}}).outcome,'partial');
  }
});
test('only a later actual save at the same target resolves a known failed save',()=>{
  for(const status of ['refused','failed']){
    const fail=step('op1','file_write','dir/b.txt',status);
    assert.equal(result([fail,step('op2','file_write','./dir/b.txt','succeeded',proof)]).outcome,'completed');
    for(const other of [step('op3','file_write','else/b.txt','succeeded',proof),step('op4','file_read','dir/b.txt','succeeded'),
      step('op5','file_write','dir/b.txt','succeeded',{...proof,replayed:true}),step('op6','file_mkdir','dir/b.txt','succeeded')])
      assert.equal(result([fail,other]).outcome,'partial');
  }
});
test('a transport interruption stays uncertain even with a later unrelated success or a different operation on the same target',()=>{
  const recovered=step('third','file_write','B.txt','succeeded',proof);
  for(const rows of [[uncertain],[read,uncertain],[uncertain,written],[uncertain,recovered]]){
    const r=result(rows);
    assert.equal(r.outcome,'partial');
    assert.equal(r.reason,'ACTION_OUTCOME_UNKNOWN');
    assert.equal(r.effects.uncertain,1);
    assert.match(r.message,/unknown|uncertain|confirm/i);
    assert.equal(r.state.phase,'finished');
  }
});
test('a host replay is counted once and cannot replace another target or invent a second success',()=>{
  const replay=step('repeat','file_write','A.txt','succeeded',{...proof,replayed:true,operationId:'first'});
  const r=result([written,replay]);
  assert.equal(r.completedSteps,1);
  assert.equal(r.effects.succeeded,1);
  assert.equal(r.effects.replayed,1);
  assert.deepEqual(r.evidenceIds,['first']);
  assert.equal(result([written,step('change','file_write','B.txt','succeeded',{...proof,replayed:true,operationId:'first'})]).reason,'ACTION_OUTCOME_UNKNOWN');
  assert.equal(result([step('bad','file_write','A.txt','succeeded',{replayed:true,operationId:''})]).outcome,'partial');
});
test('an outcome is never inferred from tool prose, caller arguments or an invalid readback',()=>{
  const fake=completionObservation({id:'f',name:'file_write',ok:false,executed:false,arguments:{...proof,path:'A.txt'},data:proof,output:JSON.stringify(proof)})[0];
  assert.equal(result([fake]).outcome,'partial');
  assert.equal(result([fake]).effects.verified,0);
  for (const patch of [{verified:false},{readBack:false},{bytes:17},{verification:{method:'readback',sha256:'bad',bytes:16}}])
    assert.equal(result([step('x','file_write','A.txt','succeeded',{...proof,...patch})]).reason,'ACTION_OUTCOME_UNKNOWN');
  const ok=result([written]);
  assert.equal(ok.effects.verified,1);
  assert.doesNotMatch(JSON.stringify(ok.effects),/A\.txt|bbbbbbbb/);
});
test('Node propagates publication proof, replay and an interrupted dispatch without holding back the answer',()=>{
  const tools=['file_write','file_read'];
  const turn=createCoreTurn({goal:'Update two files',allowedTools:tools,workspacePath:'/tmp',clock:()=>0});
  const batch=(id,name,path,value)=>{
    const call={id,name,arguments:{path,content:id}};
    turn.update('request');turn.update('calls',{calls:[call]});
    assert.ok(turn.permits(id));
    turn.results([{call,result:value}]);
  };
  batch('one','file_write','a',{ok:true,meta:{...proof,path:'/tmp/a',taskOperationId:'k1',operationStatus:'completed'}});
  batch('two','file_write','a',{ok:true,meta:{...proof,path:'/tmp/a',taskOperationId:'k1',operationStatus:'completed',executionStarted:false,replayed:true}});
  batch('three','file_write','b',{ok:false,error:'TIMEOUT',meta:{timedOut:true,executionStarted:true,taskOperationId:'k2'}});
  turn.candidate('I saved A. B may be pending.');
  const receipt=turn.receipt('','I saved A. B may be pending.','');
  assert.equal(receipt.reason,'ACTION_OUTCOME_UNKNOWN');
  assert.equal(receipt.effects.succeeded,1);
  assert.equal(receipt.effects.verified,1);
  assert.equal(receipt.effects.replayed,1);
  assert.equal(receipt.completedSteps,1);
  assert.match(turn.goalReply('I saved A. B may be pending.','zh'),/I saved A/);
  assert.match(turn.goalReply('I saved A. B may be pending.','zh'),/核对/);
});

test('compact durable replay cannot remove a proof and a refused proposal is not a denied user operation',()=>{
  const replay=step('copy','file_write','A.txt','succeeded',{operationId:'first',replayed:true});
  const restored=result([written,replay]);
  assert.equal(restored.outcome,'completed');
  assert.deepEqual([restored.effects.verified,restored.effects.succeeded,restored.effects.replayed],[1,1,1]);
  const rejected=completionObservation({id:'out',name:'phone_use',code:'UNKNOWN_TOOL',ok:false,executed:false})[0];
  const answer=completionResult({reply:'No device access was requested.',observations:[read,rejected]});
  assert.equal(answer.outcome,'completed');
  assert.equal(answer.effects,undefined);
});
test('a command error can be the requested result, without certifying writes or demanding a retry',()=>{
  const exit=completionObservation({id:'cmd',name:'bash',ok:false,executed:true,output:'exit 1'})[0];
  const reply='The command finished with exit code 1.';
  const state=goalCandidate(startGoal('Report the command status.'),{reply,observations:[exit],tools:['bash']});
  assert.equal(state.phase,'finished');
  assert.equal(goalReply(state,reply,'en'),reply);
  assert.notEqual(completionResult({reply,observations:[exit]}).goalState,'supported');
});
test('a partial write cannot override cancellation or remove a safety review notice',()=>{
  const actual=result([written,uncertain],{terminalReason:'CANCELLED'});
  assert.equal(actual.outcome,'cancelled');
  const answer=goalReply({...actual.state,independentReview:{status:'unavailable'}},'My draft.','zh');
  assert.match(answer,/My draft/);
  assert.match(answer,/审核未完成/);
  assert.match(answer,/避免重复/);
});

test('a trusted preflight miss is not a started change, and cannot hide a denied or uncertain write',()=>{
  const proposal=(fields={})=>completionObservation({id:'candidate',name:'phone_action',arguments:{action:'open_app'},
    preflight:true,ok:false,executed:false,receipt:{outcome:'refused'},...fields})[0];
  const read=completionObservation({id:'read',name:'file_read',ok:true,executed:true})[0];
  const outcome=observations=>completionResult({goal:'Inspect',reply:'Inspected',observations}).outcome;
  assert.equal(outcome([proposal(),read]),'completed');
  assert.equal(outcome([proposal()]),'partial');
  assert.equal(outcome([proposal({preflight:false}),read]),'partial');
  assert.equal(outcome([proposal({preflight:false,data:{preflight:true}}),read]),'partial');
  assert.equal(outcome([proposal({receipt:{outcome:'uncertain'}}),read]),'partial');
  assert.equal(outcome([proposal({executed:true,receipt:{outcome:'failed'}}),read]),'partial');
  assert.equal(outcome([proposal(),read,refused]),'partial');
  assert.equal(result([proposal(),read]).outcome,'partial');
});
