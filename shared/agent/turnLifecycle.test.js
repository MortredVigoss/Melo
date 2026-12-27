import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from './index.js';
import { CORE_VERSION } from './turn.js';

// Exercise the exact pure operation also dispatched by the mobile host.
function step(action, facts) {
  const result = evaluate({version:CORE_VERSION,op:'turnLifecycle',action,...facts});
  assert.equal(result.ok,true);
  return result.value;
}

test('recovery cannot expand the approved set or reissue an uncertain claim',()=>{
  const pending={id:'new',status:'pending'};
  const granted={bindingMatches:true,explicitResume:true,authorized:true};
  const items=[pending,{id:'paid',status:'dispatched'},{id:'saved',status:'saved',verified:true}];
  const empty={decision:'hold',completedIds:[],resumeIds:[],reviewIds:[]};
  for (const bad of [null,[],Array(129).fill(pending),[pending,pending],
    [pending,{id:'old',status:'unrecognized'}],[{...pending,verified:true}],[{...pending,id:'  '}],
    [pending,{id:'saved',status:'saved',verified:'true'}]]) {
    assert.deepEqual(step('recover',{...granted,items:bad}),empty);
  }
  for (const key of Object.keys(granted)) for (const flag of [false,1,null,'true',undefined]) {
    assert.deepEqual(step('recover',{items,...granted,[key]:flag}),
      {decision:'review',completedIds:['saved'],resumeIds:[],reviewIds:['paid']});
  }
  assert.deepEqual(step('recover',{items,...granted}),
    {decision:'resume',completedIds:['saved'],resumeIds:['new'],reviewIds:['paid']});
});

test('only a new ID may execute, and exactly one terminal transition can win', () => {
  assert.equal(step('admit',{exists:false}).decision,'start');
  assert.equal(step('admit',{exists:false,replayOnly:true}).decision,'interrupted');
  for (const status of ['running','completed','cancelled','interrupted','failed','unknown',undefined]) {
    const facts = {exists:true,matches:true,status};
    assert.equal(step('admit',{...facts,matches:false}).decision,'conflict');
    assert.equal(step('admit',facts).decision,
      status === 'completed' ? 'replay' : status === 'running' ? 'busy' : 'interrupted');
    for (const [event,terminal] of Object.entries({commit:'completed',cancel:'cancelled',fail:'failed',restart:'interrupted'})) {
      const next = step('transition',{status,event});
      if (status === 'running') assert.deepEqual(next,{decision:'finish',status:terminal});
      else assert.deepEqual(next,{decision:'ignore',status});
    }
  }
  assert.equal(step('transition',{status:'running',event:'toString'}).decision,'ignore');
});

test('continuation needs affirmative, current, non-replay evidence at settlement and dispatch', () => {
  const facts = {saved:true,delivered:true,current:true,replayed:false,requiresReview:false,pending:false};
  assert.equal(step('continuation',facts).decision,'continue');
  assert.equal(step('continuation',{...facts,pending:true}).decision,'wait');
  for (const [key,value] of Object.entries(facts)) {
    for (const unknown of [null,undefined,'false',0]) {
      assert.equal(step('continuation',{...facts,[key]:unknown}).decision,'hold',key);
    }
    if (key !== 'pending') assert.equal(step('continuation',{...facts,[key]:!value,pending:true}).decision,'hold',key);
  }
});

test('a saved failure is replayable but cannot authorize another execution', () => {
  const good = {outcome:'completed',messageSaved:true};
  assert.deepEqual(step('delivery',good),{outcome:'completed',phase:'complete',delivered:true});
  for (const metadata of [{completion:{outcome:'unverified'}},{completion:{outcome:'cancelled'}},
    {completion:{outcome:'unknown'}},{executionError:'MODEL_ERROR'}]) {
    assert.equal(step('delivery',{...good,assistantMessage:{metadata}}).delivered,false);
  }
  for (const messageSaved of [false,'false',null]) {
    assert.equal(step('delivery',{...good,messageSaved}).delivered,false);
  }
  assert.equal(step('failure',{saved:true,paid:true,cancelled:true}).decision,'settle');
  assert.equal(step('failure',{saved:true,discarded:true}).decision,'discard');
});

test('recovery distinguishes unchanged IDs, verified cursors and fresh billable actions', () => {
  const paid = {interrupted:true,paid:true,exact:false,sameContent:false};
  assert.equal(step('retry',paid).decision,'confirm');
  assert.equal(step('retry',{...paid,exact:true}).decision,'replay');
  assert.equal(step('retry',{...paid,checkpoint:true}).decision,'resume');
  assert.equal(step('retry',{...paid,exact:true,explicitRestart:true}).decision,'new');
  assert.equal(step('retry',{...paid,paid:false,sameContent:true}).decision,'confirm');
  assert.equal(step('retry',{...paid,paid:false}).decision,'new');
  assert.equal(step('retry',{paid:true}).decision,'confirm');
  assert.equal(step('failure',{cancelled:true,paid:false}).decision,'discard');
  assert.deepEqual(step('failure',{cancelled:true,paid:true}),{decision:'park',interrupted:true});
  for (const code of ['MODEL_ERROR','STREAM_INTERRUPTED','REQUEST_IN_PROGRESS','REPLY_UNAVAILABLE']) {
    assert.deepEqual(step('failure',{code,paid:true}),{decision:'recover',interrupted:true});
  }
});

test('all hosts distinguish withheld, active, interrupted and replayed calls before deciding on another write', () => {
  const cases = [
    [{started:false,ok:false,code:'TIMEOUT'}, 'not_started','refused',false],
    [{started:true,ok:false,code:'TIMEOUT'},'unknown','uncertain',true],
    [{started:true,ok:false,code:'FILE_OUTCOME_UNKNOWN'},'unknown','uncertain',true],
    [{started:true,ok:false,refused:true},'not_started','refused',false],
    [{started:false,ok:false,status:'running'},'not_started','uncertain',false],
    [{started:false,replayed:true,operationId:'call-1',ok:true},'not_started','succeeded',false],
    [{started:true,ok:true},'returned','succeeded',true],
    [{started:true,ok:false},'error_returned','failed',true],
    [{started:true,ok:false,partial:true},'error_returned','partial',true],
  ];
  for(const [facts,signal,outcome,started] of cases) {
    const row=step('toolResult',facts);
    assert.equal(row.effectState,signal,JSON.stringify(facts));
    assert.equal(row.receipt.outcome,outcome);
    assert.equal(row.executed,started);
    assert.equal(row.hold,outcome==='uncertain'||outcome==='partial');
  }
  assert.equal(step('toolResult',{started:false,ok:true,replayed:true}).receipt.outcome,'uncertain');
});
