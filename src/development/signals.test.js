import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createLoopTrace, withLoopTrace, traceEvent, currentLoopTrace, waitForLoopTraceWrites } from '../runtime/loopTrace.js';
import { drainPostTurnTasks } from '../runtime/postTurnTasks.js';
import { developmentSignals } from './signals.js';

async function setup(t) {
  const home=await mkdtemp(join(tmpdir(),'melo-improvement-'));
  t.after(async()=>{await waitForLoopTraceWrites(home);await drainPostTurnTasks(home);await rm(home,{recursive:true,force:true});});
  const queue=developmentSignals(home);
  const emit=async (runId,types=[],completion={outcome:'completed'},metadata={})=>{
    let traceId;
    await withLoopTrace({home,runId,goal:'private prompt',metadata:{chatId:'private-chat',...metadata}},async()=>{
      traceId=currentLoopTrace().root.traceId;
      for(const [type,data] of types) traceEvent(type,data);
      return {completion};
    });
    await drainPostTurnTasks(home);
    return traceId;
  };
  return {home,queue,emit};
}
const changed=[['image.dispatch.started',{}],['image.plan.changed',{}],['image.dispatch.started',{}]];
const dispatched=[['tool.dispatch.started',{name:'private-tool'}]];
const timeout=[...dispatched,['tool.result',{effectState:'unknown'}]];
const repeated=[...dispatched,['tool.result',{effectState:'error_returned'}]];

test('observation is opt-in, local, post-turn, idempotent and excludes payloads and external names',async t=>{
  const {queue,home,emit}=await setup(t);
  const privateId=await emit('private-run',timeout);
  assert.deepEqual((await queue.scan()).issues,[]);
  await new Promise(resolve=>setTimeout(resolve,5));
  await queue.configure(true);
  await queue.scan();
  assert.deepEqual((await queue.snapshot()).issues,[]);
  await emit('remote',timeout,undefined,{localObservation:false});
  await emit('simulated',timeout,undefined,{simulated:true});
  await emit('denied',[['tool.result',{effectState:'unknown'}]]);
  await emit('guarded',changed.slice(0,2));
  assert.equal((await queue.snapshot()).issues.length,0);
  const id=await emit('x',timeout);
  const [found]=(await queue.snapshot()).issues;
  assert.equal(found.kind,'unknown_effect');
  await emit('x',timeout);
  await Promise.all([queue.scan(),queue.scan({traceId:id})]);
  assert.equal((await queue.snapshot()).issues[0].count,1);
  await queue.configure(false);
  await emit('disabled',timeout);
  const result=await queue.scan({traceId:privateId,feedback:true});
  assert.equal(result.issues.find(i=>i.kind==='user_feedback').count,1);
  assert.equal(result.issues.find(i=>i.kind==='unknown_effect').count,2);
  const disk=await readFile(join(home,'development','signals.json'),'utf8');
  for(const value of ['private-tool','private-run','private prompt','private-chat',id,privateId]) assert.ok(!disk.includes(value));
  assert.equal((await developmentSignals(home).snapshot()).enabled,false);
  await assert.rejects(queue.configure('yes'));
  await assert.rejects(queue.scan({feedback:true}));
  await assert.rejects(queue.scan({traceId:'../foreign'}));
  await symlink(join(home,'traces',id),join(home,'traces','alias'));
  await assert.rejects(queue.scan({traceId:'alias'}));
});

test('classifies repeated independent failures and missing evidence but ignores cancelled runs and incomplete tails',async t=>{
  const {queue,home,emit}=await setup(t);
  await queue.configure(true);
  await emit('cancelled',repeated,{outcome:'cancelled'});
  for(const id of ['a','b','b']) await emit(id,repeated,{outcome:'failed'});
  assert.equal((await queue.snapshot()).issues.length,0);
  await emit('c',repeated,{outcome:'failed'});
  assert.equal((await queue.snapshot()).issues[0].count,3);
  await emit('delivery',[],{outcome:'completed',kind:'action',completedSteps:1,evidenceIds:[]});
  assert.equal((await queue.snapshot()).issues[0].kind,'incomplete_delivery');
  const broken=await emit('lost');
  const file=join(home,'traces',broken,'events.jsonl');
  await writeFile(file,(await readFile(file,'utf8')).split('\n')[0]+'\n');
  await assert.rejects(queue.scan({traceId:broken,feedback:true}));
  assert.equal((await queue.scan()).invalid,1);
  assert.equal((await queue.scan()).invalid,1);
});

test('latency requires comparable successful runs, a baseline and three distinct outliers',async t=>{
  const {queue,home}=await setup(t);
  await queue.configure(true);
  let time=0;
  for(let i=0;i<8;i++) {
    const root=createLoopTrace({home,runId:'speed-'+i,clock:()=>time});
    root.record({type:'run.started',data:{kind:'chat',host:'node',localObservation:true}});
    time+=i<5?100:201;
    await root.finish({outcome:'completed'});
    const {issues}=await queue.scan({traceId:root.traceId});
    if(i<7)assert.equal(issues.length,0);
    else assert.equal(issues[0].kind,'slow_turn');
  }
});

test('only a live matching release may reopen a linked issue, never an imported revision or user re-scan',async t=>{
  const {queue,home,emit}=await setup(t);
  await queue.configure(true);
  await emit('baseline',changed);
  const [issue]=(await queue.snapshot()).issues;
  assert.equal(issue.kind,'image_plan_changed');
  const proposal=await queue.proposal(issue.id);
  assert.equal(proposal.id,issue.id);
  assert.ok(proposal.commands[0].includes('src/services/chat/imageTurn.regression.test.js'));
  const jobId='dev_'+randomUUID(),release='b'.repeat(40);
  await queue.bind(issue.id,jobId);
  await assert.rejects(queue.bind(issue.id,'dev_'+randomUUID()));
  await assert.rejects(queue.released(issue.id,'dev_'+randomUUID(),release));
  await queue.released(issue.id,jobId,release);
  const manual=createLoopTrace({home});
  manual.record({type:'run.started',data:{kind:'chat',host:'node',localObservation:true,releaseRevision:release}});
  for(const [type,data] of changed)manual.record({type,data});
  await manual.finish({outcome:'completed'});
  await queue.scan({traceId:manual.traceId});
  assert.equal((await queue.snapshot()).issues.find(i=>i.id===issue.id).observations,0);
  const previous=process.env.MELO_RELEASE_REVISION;
  try{
    process.env.MELO_RELEASE_REVISION=release;
    await emit('verified',changed.slice(0,2));
    await emit('defect',changed);
    await queue.released(issue.id,jobId,release);
    const row=(await developmentSignals(home).snapshot()).issues.find(i=>i.id===issue.id);
    assert.equal(row.status,'reopened');
    assert.equal(row.observations,2);
    assert.equal(row.recurrences,1);
  } finally {
    if(previous===undefined)delete process.env.MELO_RELEASE_REVISION;
    else process.env.MELO_RELEASE_REVISION=previous;
  }
});


test('an intercepted image change is reportable on request but is not automatically a defect',async t=>{
  const {queue,emit}=await setup(t);
  const traceId=await emit('manual-change',changed.slice(0,2));
  const {issues}=await queue.scan({traceId,feedback:true});
  assert.equal(issues.length,1);
  assert.equal(issues[0].kind,'user_feedback');
  assert.equal(issues[0].domain,'image');
  assert.equal(issues[0].recurrences,0);
});

test('contract registration pins only the verifier coordinates and is idempotent per version, seed and case',async t=>{
  const {queue,home}=await setup(t);
  const entry={kind:'contract_failure',version:'a'.repeat(40),caseId:'budget.A+A-B+B-',seed:0,evidenceHash:'e'.repeat(64)};
  const [issue,copy]=await Promise.all([queue.registerContract({...entry,content:'private input'}),queue.registerContract(entry)]);
  assert.deepEqual(copy,issue);
  const proposal=await queue.proposal(issue.id);
  assert.deepEqual(proposal.commands,[['node','scripts/verify-contracts.js']]);
  assert.deepEqual(proposal.contract,{caseId:entry.caseId,seed:0,evidenceHash:entry.evidenceHash});
  assert.equal(proposal.version,entry.version);
  assert.equal(issue.count,1);
  const next = await queue.registerContract({...entry,evidenceHash:'f'.repeat(64)});
  assert.notEqual(next.id,issue.id);
  assert.equal(next.contract.evidenceHash,'f'.repeat(64));
  assert.equal((await queue.proposal(issue.id)).contract.evidenceHash,entry.evidenceHash);
  for (const patch of [{version:'a'.repeat(39)},{caseId:'--other'},{caseId:'../private'},{caseId:'a b'},{seed:-1},{seed:4294967296},{seed:null},{kind:'user_feedback'},{evidenceHash:'no'}]) {
    await assert.rejects(queue.registerContract({...entry,...patch}));
  }
  for (const patch of [{version:'b'.repeat(40)},{caseId:'budget.A+A-A-'},{seed:1}]) {
    assert.notEqual((await queue.registerContract({...entry,...patch})).id,issue.id);
  }
  const state=await developmentSignals(home).snapshot();
  assert.equal(state.enabled,false);
  assert.equal(state.issues.length,5);
  assert.ok(!(await readFile(join(home,'development','signals.json'),'utf8')).includes('private input'));
});

test('an ID alone cannot enroll a disabled user or backfill pre-opt-in traces',async t=>{
  const {queue,emit}=await setup(t);
  const old=await emit('old-run',timeout);
  await assert.rejects(queue.scan({traceId:old}),/disabled/);
  await new Promise(resolve=>setTimeout(resolve,5));
  await queue.configure(true);
  assert.deepEqual((await queue.scan({traceId:old})).issues,[]);
  assert.equal((await queue.scan({traceId:old,feedback:true})).issues.length,2);
});

test('a blocked image plan is reportable as feedback and cannot count as a dispatched regression',async t=>{
  const {queue,emit}=await setup(t);
  await queue.configure(true);
  const id=await emit('guard',changed.slice(0,2),{outcome:'partial'});
  assert.deepEqual((await queue.snapshot()).issues,[]);
  const result=await queue.scan({traceId:id,feedback:true});
  assert.deepEqual(result.issues.map(i=>i.kind),['user_feedback']);
});

test('actual dispatch is required after a guard, and a new model request retires a rejected frame', async t => {
  const {queue,emit} = await setup(t);
  await queue.configure(true);
  const denied = ['authority.tightened',{tools:true}];
  const reject = ['protocol.rejected',{}];
  const sent = ['tool.dispatch.started',{write:true}];
  const receipt = ['tool.result',{effectState:'returned',ok:true}];
  const unstarted = ['tool.result',{effectState:'not_started'}];
  await emit('safe',[denied,reject,unstarted],{outcome:'blocked'});
  await emit('after-valid',[reject,['model.request.started',{}],sent,receipt]);
  assert.deepEqual((await queue.snapshot()).issues,[]);
  const expected = [
    ['permission_mismatch',[denied,sent,receipt]],
    ['protocol_mismatch',[reject,sent,receipt]],
    ['duplicate_effect',[sent,receipt,sent,receipt]],
    ['recovery_mismatch',[sent,['tool.result',{effectState:'returned',replayed:true}]]],
    ['budget_mismatch',[['budget.snapshot',{claimIssue:true}]]],
    ['file_outcome_unknown',[sent,['tool.result',{effectState:'unknown',fileUnconfirmed:true}]]],
  ];
  for (const [kind, events] of expected) {
    await emit(kind,events);
    const row = (await queue.snapshot()).issues.find(item=>item.kind===kind);
    assert.ok(row,kind);
    assert.equal(row.risk,'high');
    const advice=await queue.proposal(row.id);
    assert.equal(advice.commands[0][0],'node');
    assert.ok(advice.commands[0].at(-1).endsWith('.test.js'));
  }
});

test('real tool boundaries distinguish a refused dispatch, an uncertain file and a replay',async t=>{
  const {traceToolCall,traceToolDispatch}=await import('../runtime/loopTrace.js');
  const {home,queue}=await setup(t);
  await queue.configure(true);
  await withLoopTrace({home,runId:'receipts'},async()=>{
    const call=(id,start,result)=>traceToolCall({id:'file_write'}, {}, {toolCallId:id},async()=>{
      if(start)traceToolDispatch('file_write');
      return result;
    });
    await call('refusal',true,{ok:false,error:'FILE_OUTCOME_UNKNOWN',meta:{executionStarted:false}});
    await call('replay',false,{ok:true,meta:{replayed:true}});
    await call('issued',true,{ok:false,error:'FILE_OUTCOME_UNKNOWN',meta:{executionStarted:true}});
    return {completion:{outcome:'partial'}};
  });
  await drainPostTurnTasks(home);
  const {issues}=await queue.snapshot();
  assert.deepEqual(issues.map(i=>i.kind),['file_outcome_unknown']);
  assert.equal(issues[0].count,1);
});

test('a real supplement uses its bound trace, never captures the note, and distinguishes guard vs send',async t=>{
  const {beginSupplements,bindImagePlan,addSupplement,endSupplements}=await import('../services/chat/supplements.js');
  const {home,queue}=await setup(t);
  await queue.configure(true);
  for (const dispatch of [false,true]) {
    const requestId='scope-'+dispatch, chatId='private-chat';
    const context={home,requestId};
    const run=beginSupplements(chatId,context,'逐张处理图片');
    const start=Promise.withResolvers(),next=Promise.withResolvers();
    try {
      const work=withLoopTrace({home,runId:requestId},async()=>{
        const stop=bindImagePlan(chatId,context,{ids:['x','y'],count:2,grouping:'separate'});
        traceEvent('image.dispatch.started',{remote:true});
        start.resolve();
        await next.promise;
        assert.equal(stop(),'IMAGE_PLAN_CHANGED');
        if(dispatch)traceEvent('image.dispatch.started',{remote:true});
        return {completion:{outcome:'partial'}};
      });
      await start.promise;
      assert.ok(addSupplement(chatId,'改成合并处理 private-supplement',{...context,supplementId:'update'}));
      next.resolve();
      await work;
      await drainPostTurnTasks(home);
      const state=await queue.snapshot();
      assert.deepEqual(state.issues.map(row=>row.kind),dispatch?['image_plan_changed']:[]);
      assert.doesNotMatch(await readFile(join(home,'development','signals.json'),'utf8'),/private-supplement|private-chat/);
    } finally { next.resolve(); endSupplements(chatId,run); }
  }
});

test('structural probes can be regenerated using only rule and build, independent of user content',async t=>{
  const {generateRegressions}=await import('./regression.js');
  const {queue,home,emit}=await setup(t);
  await queue.configure(true);
  const sent=['tool.dispatch.started',{write:true}];
  const paid=['tool.result',{effectState:'returned',ok:true}];
  for (const [runId,events,group] of [
    ['first',changed,'image'],
    ['access',[['authority.tightened',{tools:true}],sent,paid],'access'],
    ['budget',[['budget.snapshot',{claimIssue:true}]],'budget'],
    ['delivery',[sent,paid,sent,paid],'delivery'],
    ['file',[sent,['tool.result',{effectState:'unknown',fileUnconfirmed:true}]],'effect'],
    ['recovery',[sent,['tool.result',{effectState:'returned',replayed:true}]],'recovery'],
  ]) {
    await emit(runId,events);
    const [issue]=(await queue.snapshot()).issues;
    const {probe}=await queue.proposal(issue.id);
    assert.equal(probe.group,group);
    assert.deepEqual(Object.keys(probe).sort(),['group','seed']);
    assert.ok(generateRegressions(probe.seed).some(row=>row.id.startsWith(probe.group+'.')));
    assert.deepEqual((await developmentSignals(home).proposal(issue.id)).probe,probe);
  }
  const report=await queue.registerContract({kind:'contract_failure',caseId:'effect.file_restore.list',version:'a'.repeat(40),seed:1,evidenceHash:'d'.repeat(64)});
  assert.equal((await queue.proposal(report.id)).probe,undefined);
  const id=await emit('comment');
  const [comment]=(await queue.scan({traceId:id,feedback:true})).issues;
  assert.equal(comment.kind,'user_feedback');
  assert.equal((await queue.proposal(comment.id)).probe,undefined);
});

test('a private trace selection never leaks unrelated metadata through snapshots or proposals',async t=>{
  const {home,queue}=await setup(t);
  const issue=await queue.registerContract({kind:'contract_failure',caseId:'image.stop',version:'a'.repeat(40),seed:7,evidenceHash:'d'.repeat(64)});
  const file=join(home,'development','signals.json');
  const state=JSON.parse(await readFile(file,'utf8'));
  state.issues[0].raw='private-preview';
  state.issues[0].contract.prompt='private-wording';
  await writeFile(file,JSON.stringify(state));
  assert.doesNotMatch(JSON.stringify(await queue.snapshot()),/private-/);
  assert.doesNotMatch(JSON.stringify(await queue.proposal(issue.id)),/private-/);
});

test('the same run is counted independently per revision even when the request ID needs normalization',async t=>{
  const {queue,emit}=await setup(t);
  await queue.configure(true);
  const previous=process.env.MELO_RELEASE_REVISION;
  try {
    for(const version of ['a','a','b']) {
      process.env.MELO_RELEASE_REVISION=version.repeat(40);
      await emit('a.b:case',changed);
    }
    const issues=(await queue.snapshot()).issues;
    assert.deepEqual(issues.map(item=>item.count),[1,1]);
    assert.notEqual(issues[0].version,issues[1].version);
    const a=await queue.proposal(issues[0].id), b=await queue.proposal(issues[1].id);
    assert.notEqual(a.probe.seed,b.probe.seed);
  } finally {
    if(previous===undefined)delete process.env.MELO_RELEASE_REVISION;
    else process.env.MELO_RELEASE_REVISION=previous;
  }
});

test('only the image adapter which crossed its access check records a dispatch attempt',async t=>{
  const {generateApiImage}=await import('../images/openaiImageEngine.js');
  const {createRequestContext}=await import('../runtime/requestContext.js');
  const {runWithRequestContext}=await import('../runtime/requestScope.js');
  const {readLocalTrace}=await import('../runtime/loopTrace.js');
  const {queue,home}=await setup(t);
  await queue.configure(true);
  for (const denied of [true,false]) {
    let root,posted=0;
    const context={...createRequestContext({home,env:{MELO_MOCK_RESPONSE:'synthetic'}}),requestToolPolicy:{fetchForbidden:denied}};
    await runWithRequestContext(context,()=>withLoopTrace({home,runId:'image-test-'+denied},async()=>{
      root=currentLoopTrace().root;
      if (denied) traceEvent('authority.tightened',{offline:true});
      await assert.rejects(generateApiImage({connection:{apiKey:'secret-placeholder',model:'fixture',baseUrl:'https://fixture.invalid/v1'},
        prompt:'fixture caption',fetchImpl:async()=>{posted++;return new Response('refusal',{status:422});}}),
        {code:denied?'REQUEST_TOOL_DENIED':'IMAGE_PROVIDER_REJECTED'});
      return {completion:{outcome:'blocked'}};
    }));
    await drainPostTurnTasks(home);
    const rows=(await readLocalTrace(root.directory)).events.filter(row=>row.type==='image.dispatch.started');
    assert.equal(posted,denied?0:1);
    assert.equal(rows.length,posted);
    if(posted) assert.deepEqual(rows[0].data,{remote:true});
  }
  assert.deepEqual((await queue.snapshot()).issues,[]);
});

test('timing out a read and blocking an unstarted write cannot signal an unknown mutation',async t=>{
  const {traceToolCall,traceToolDispatch}=await import('../runtime/loopTrace.js');
  const {queue,home}=await setup(t);
  await queue.configure(true);
  await withLoopTrace({home,runId:'read-timeout'},async()=>{
    await traceToolCall({id:'file_read'}, {}, {toolCallId:'read'},async()=>{
      traceToolDispatch('file_read');
      return {ok:false,error:'TOOL_TIMEOUT',meta:{timedOut:true}};
    });
    return {completion:{outcome:'partial'}};
  });
  await drainPostTurnTasks(home);
  assert.deepEqual((await queue.snapshot()).issues,[]);
  await withLoopTrace({home,runId:'orphan'},async()=>{
    traceEvent('tool.dispatch.started',{write:true});
    return {completion:{outcome:'completed'}};
  });
  await drainPostTurnTasks(home);
  assert.deepEqual((await queue.snapshot()).issues.map(i=>i.kind),['unknown_effect']);
});

test('unconfirmed outcomes cannot establish successful post-release observations or delivery evidence',async t=>{
  const {queue,emit}=await setup(t);
  const previous=process.env.MELO_RELEASE_REVISION;
  try {
    await queue.configure(true);
    await emit('failure',changed);
    const [issue]=(await queue.snapshot()).issues;
    const job='dev_'+randomUUID(),version='f'.repeat(40);
    await queue.bind(issue.id,job);
    await queue.released(issue.id,job,version);
    process.env.MELO_RELEASE_REVISION=version;
    await emit('interrupted',changed.slice(0,1),{outcome:'unknown'});
    await emit('false-delivery',changed.slice(0,1),{outcome:'completed',kind:'action',completedSteps:2,evidenceIds:['one','one']});
    const {issues}=await queue.snapshot();
    assert.equal(issues.find(i=>i.id===issue.id).observations,0);
    assert.equal(issues.find(i=>i.kind==='incomplete_delivery').count,1);
  } finally {
    if(previous===undefined)delete process.env.MELO_RELEASE_REVISION;
    else process.env.MELO_RELEASE_REVISION=previous;
  }
});


test('legacy and fresh proofs remain independently bound when observations or the verifier change',async t=>{
  const {home,queue}=await setup(t);
  const entry={kind:'contract_failure',version:'e'.repeat(40),caseId:'image.regroup',seed:47,evidenceHash:'d'.repeat(64)};
  const first=await queue.registerContract(entry);
  const job='dev_'+randomUUID();
  await queue.bind(first.id,job);
  const file=join(home,'development','signals.json');
  const state=JSON.parse(await readFile(file,'utf8'));
  const legacy='signal_'+createHash('sha256').update(JSON.stringify([entry.kind,entry.version,entry.caseId,entry.seed])).digest('hex').slice(0,24);
  state.issues[0].id=legacy;
  await writeFile(file,JSON.stringify(state));
  const reopened=developmentSignals(home);
  assert.equal((await reopened.registerContract(entry)).id,legacy);
  const updated={...entry,evidenceHash:'a'.repeat(64)};
  const [second,same]=await Promise.all([queue.registerContract(updated),reopened.registerContract(updated)]);
  assert.notEqual(second.id,legacy);
  assert.equal(second.id,same.id);
  assert.equal(second.status,'open');
  const other='dev_'+randomUUID();
  await reopened.bind(second.id,other);
  const current=(await queue.snapshot()).issues;
  assert.deepEqual(current.map(i=>[i.id,i.jobId,i.contract.evidenceHash]),[[second.id,other,updated.evidenceHash],[legacy,job,entry.evidenceHash]]);
  assert.equal((await queue.proposal(legacy)).contract.evidenceHash,entry.evidenceHash);
  assert.equal((await queue.proposal(second.id)).contract.evidenceHash,updated.evidenceHash);
});
