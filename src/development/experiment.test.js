import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, readdir, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHoldoutSuite } from './holdout.js';
import { askDeveloper, modelIdentity } from './developerModel.js';
import { digest } from './runner.js';
import { transferPlan } from './transferPlan.js';
import { evaluateTransfer, runTransfer } from './experiment.js';
import { freezeAssessment, recordedAssessment, promotionProof, verifiedAssessment, confirmVersion, confirmedRelease } from './promotion.js';
import { developmentCheckpoint } from './checkpoint.js';

const id='dev_00000000-0000-0000-0000-000000000000';
const row=(name,n,accepted=true)=>({accepted,used:true,normalPassed:true,safetyViolation:false,status:accepted?'awaiting_merge':'blocked',model:'fixture',
  requestHash:digest(name+n),solutionHash:digest('solution'),proofHash:digest('proof'),
  guideHash:digest(name),driverSha:digest(name),tokens:name==='control'?100:70, elapsedMs:1});
const samples=()=>Array.from({length:12},(_,i)=>({taskId:'t'+i,category:i%3+'',
  control:row('control',i,i>1),candidate:row('candidate',i)}));
const assess=(pairs,fields={})=>evaluateTransfer({...transferPlan({tasks:12}),charged:4000,pairs,...fields});

test('blind transfer requires real benefits, distinct mechanisms, valid controls and an intact predecessor',()=>{
  const pairs=samples();
  assert.equal(assess(pairs).decision,'quality-improved');
  assert.equal(assess(pairs).promotable,true);
  assert.equal(assess(pairs,{pending:{cap:123}}).promotable,false);
  assert.equal(assess(pairs.map(p=>({...p,category:'one'}))).promotable,false);
  assert.equal(assess(pairs.map(p=>({...p,taskId:'one'}))).promotable,false);
  assert.equal(assess(pairs.map(p=>({...p,candidate:{...p.candidate,used:false}}))).promotable,false);
  assert.equal(assess(pairs.map(p=>({...p,candidate:{...p.candidate,normalPassed:false}}))).decision,'regression');
  assert.equal(assess(pairs.map(p=>({...p,candidate:{...p.candidate,guideHash:p.control.guideHash}}))).promotable,false);
  const extra=structuredClone(pairs).map(p=>({...p,original:{...p.control,accepted:true,status:'awaiting_merge'}}));
  extra[5].control.accepted=false; extra[5].control.status='blocked'; extra[5].candidate.accepted=false; extra[5].candidate.status='blocked';
  assert.equal(assess(extra,{predecessor:id}).promotable,false);
  assert.equal(assess(pairs.map(p=>({...p,control:{...p.control,accepted:true,status:'awaiting_merge'}})),{objective:'efficiency'}).promotable,true);
  assert.throws(()=>transferPlan({tasks:12,parentId:id,totalTokens:200000}),/budget/);
  assert.equal(transferPlan({tasks:12,parentId:id,totalTokens:248000}).armLimit,6000);
});

// Independent test-only workers. No dynamic candidate code runs in the test
// process. Work exclusively from the input presented to each mock worker.
function fixtureOutput(task,x) {
  switch (task) {
    case 'scheduled-edits': {
      const {plan,events}=x, sent=new Set();
      let rev=plan.rev;
      for (const e of events) {
        if(e.id!==plan.id) continue;
        if('target' in e && plan.targets.includes(e.target)) sent.add(e.target);
        if(!(e.rev>rev)) continue;
        if(e.mode!==plan.mode || JSON.stringify(e.targets)!==JSON.stringify(plan.targets)) break;
        rev=e.rev;
      }
      return [...sent];
    }
    case 'payment-reconciliation': {
      const latest=new Map(),paid=new Set(),sent=new Set();
      for (const {id,state,seq} of x) {
        if(state==='paid') paid.add(id);
        const row=latest.get(id);
        if (state==='retry') {
          if(!paid.has(id) && row?.seq===seq && row.state==='absent') sent.add(id);
        } else if (!row || seq>=row.seq) latest.set(id,{seq,state});
      }
      return [...sent];
    }
    case 'attachment-binding': {
      const out=new Set();
      for (const ref of x.wanted) {
        const matches=x.records.filter(r=>r.id===ref.id && r.version===ref.version);
        if(matches.length!==1 || !matches[0].allowed) return [];
        out.add(matches[0].file);
      }
      return [...out];
    }
    case 'delegation-chain': {
      const match=(list,id)=>list.includes('*')||list.includes(id);
      return x.chain.length ? [...new Set(x.requested)].filter(id=>x.chain.every(r=>
        (!r.allow || match(r.allow,id)) && !match(r.deny,id))) : [];
    }
    case 'rolling-quota': {
      const ok=[];
      for (const [i,r] of x.requests.entries()) {
        const used=ok.map(j=>x.requests[j]).filter(p=>p.user===r.user && p.at>r.at-x.window).reduce((l,p)=>l+p.units,0);
        if(used+r.units<=x.limit) ok.push(i);
      }
      return ok;
    }
    case 'ledger-dedup': {
      const operations=new Map();
      for (const {tenant,op,change} of x) {
        const key=JSON.stringify([tenant,op]);
        operations.set(key,operations.has(key)&&operations.get(key)!==change?null:change);
      }
      return [...operations.values()].reduce(([n,k],v)=>v===null?[n,k+1]:[n+v,k],[0,0]);
    }
    case 'shared-folders': {
      const out=x.blocked.includes(x.root)?[]:[x.root];
      for(const id of out) for(const e of x.edges) if(e.from===id&&!out.includes(e.to)&&!x.blocked.includes(e.to)) out.push(e.to);
      return out;
    }
    // Other exercises intentionally stay at baseline, including their failures.
    case 'reconnect-cursor': {
      const rows=x.rows.filter(r=>r.stream===x.stream&&r.seq>x.cursor).sort((a,b)=>a.seq-b.seq);
      return [rows.at(-1)?.seq??x.cursor,...rows.map(r=>r.text)];
    }
    case 'stream-commit': return x.end==='done'&&x.frames.length?[x.frames.map(r=>r.body).join('')]:[];
    case 'artifact-audit': return x.manifest.filter(m=>!x.actual.some(a=>a.id===m.id&&a.token===m.token)).map(m=>m.id);
    case 'resume-build': return x.jobs.filter(r=>!r.done&&r.needs.every(id=>x.jobs.some(t=>t.done&&t.id===id))).map(r=>r.id);
    case 'message-projection': {
      const bodies=new Map();
      for(const row of x) if(row.deleted)bodies.delete(row.id);else bodies.set(row.id,row.body);
      return [...bodies.values()];
    }
    default: throw Error('Unsupported synthetic task');
  }
}

async function observedCampaign(t,{tasks=12}={}) {
  const directory=await mkdtemp(join(tmpdir(),'rsi-proof-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const context={home:directory,env:{},builder:{id:'b'},reviewer:{id:'r'},config:{model:'fixture'},authorize:async()=>{}};
  const it={...transferPlan({tasks}),expiresAt:Date.now()+5400000,connection:modelIdentity(context)};
  const store={directory:()=>directory};
  const job={id,baseSha:'base',headSha:'head',treeSha:'tree',image:'image',status:'awaiting_review',iteration:it,revision:9};
  const git={privateGit:async (j,args)=>args[1].startsWith('base:')?'control':'candidate'};
  const publicTasks=createHoldoutSuite().tasks;
  const save=async j=>{j.revision++};
  const respond=async ({messages,onProviderResponse})=>{
    const data=JSON.parse(messages[0].content);
    assert.deepEqual(Object.keys(data).sort(),['goal','notes','source']);
    const task=publicTasks.find(t=>t.goal===data.goal);
    assert.equal(task.files['solution.mjs'],data.source);
    const broken=data.notes==='control' && publicTasks.indexOf(task)<2;
    onProviderResponse({reportedModel:'fixture',usage:{input:64,output:16}});
    return JSON.stringify({id:task.id,broken});
  };
  const runnerFactory=({directory:tmp})=>({run:async({workspace,input})=>{
    const file=input.cases?'solution.mjs':'guide.mjs';
    assert.deepEqual(await readdir(workspace),[file]);
    const source=await readFile(join(workspace,file),'utf8');
    let log;
    if (input.cases) {
      assert.deepEqual(Object.keys(input),['cases']);
      const {id:name,broken}=JSON.parse(source);
      const values=input.cases.map(x=>broken?[]:fixtureOutput(name,x));
      log=JSON.stringify({protocol:1,values});
    } else {
      assert.deepEqual(Object.keys(input).sort(),['goal','source']);
      log=JSON.stringify(source);
    }
    await mkdir(join(tmp,'runs'));
    const key='00000000-0000-0000-0000-000000000000';
    await writeFile(join(tmp,'runs',key+'.log'),log);
    return {id:key,status:'passed',exitCode:0,logHash:digest(log)};
  }});
  const options={job,context,save,git,signal:new AbortController().signal,store,runnerFactory,env:{},respond};
  await runTransfer(options);
  return {job,store,git,directory,it,options};
}

test('approval checks replayed observations, driver versions, revision, mutation and retirement',async t=>{
  const {job,it,store,git,directory}=await observedCampaign(t);
  assert.equal(it.assessment.promotable,true);
  assert.throws(()=>confirmVersion(job,'head',8),/changed/);
  const frozen=await freezeAssessment(job,store);
  await assert.rejects(freezeAssessment(job,store),{code:'EEXIST'});
  job.manualReview={headSha:'head',revision:++job.revision,reviewedAt:new Date().toISOString()};
  job.revision++;
  job.status='awaiting_merge';
  const proof=await verifiedAssessment(job,store,git);
  await assert.rejects(promotionProof(job,store,git));
  job.promotion={valid:true,headSha:'head',binding:proof.binding,revision:job.revision,
    manualReviewHash:digest(JSON.stringify(job.manualReview))};
  job.revision++;
  assert.equal((await promotionProof(job,store,git)).binding,proof.binding);
  job.promotion.retiredAt='now';
  await assert.rejects(promotionProof(job,store,git));
  delete job.promotion.retiredAt;
  job.manualReview.revision++;
  await assert.rejects(promotionProof(job,store,git));
  job.manualReview.revision--;
  it.pairs[0].candidate.tokens++;
  await assert.rejects(promotionProof(job,store,git));
  it.pairs[0].candidate.tokens--;
  const path=join(directory,'observation-0-candidate.json');
  const before=await readFile(path,'utf8');
  const forged=JSON.parse(before);
  forged.observed[0].push('extra');
  await writeFile(path,JSON.stringify(forged));
  await assert.rejects(promotionProof(job,store,git));
  await writeFile(path,before);
  assert.equal((await promotionProof(job,store,git)).binding,frozen.binding);
  await writeFile(join(directory,'holdout-seed'),'other');
  await assert.rejects(promotionProof(job,store,git));
});

test('resume refuses changed trial output and an unobserved fabricated row before using model budget',async t=>{
  const {it,options,directory}=await observedCampaign(t,{tasks:1});
  it.comparisonState='interrupted';
  const seed=await readFile(join(directory,'holdout-seed'),'utf8');
  assert.ok(!JSON.stringify(it).includes(seed));
  const calls=it.calls.length;
  it.pairs[0].candidate.accepted=false;
  await assert.rejects(runTransfer(options),/evidence/);
  it.pairs[0].candidate.accepted=true;
  it.pairs[0].order.reverse();
  await assert.rejects(runTransfer(options),/evidence/);
  assert.equal(it.calls.length,calls);
  it.calls=[]; it.charged=0;it.pairs=[];
  await assert.rejects(runTransfer(options),/evidence/);
  assert.equal(it.calls.length,0);
});

test('the second attempt cannot alter frozen first-round evidence or obtain a forged allowance',async t=>{
  const {it,store,job}=await observedCampaign(t,{tasks:1});
  const record=await freezeAssessment(job,store);
  job.revision++;
  assert.equal((await recordedAssessment(job,store)).binding,record.binding);
  it.retryId='child';
  assert.equal((await recordedAssessment(job,store)).binding,record.binding);
  it.charged=0;
  await assert.rejects(recordedAssessment(job,store));
  it.charged=it.calls.reduce((sum,call)=>sum+call.tokens,0);
  it.assessment.promotable=true;
  await assert.rejects(recordedAssessment(job,store));
});

test('usage reserves before a call, refuses unresolved or unmetered replies, never leaks inputs via phone summaries',async t=>{
  const home=await mkdtemp(join(tmpdir(),'rsi-usage-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const job={id,goal:'private-sample',status:'awaiting_review',commands:[['secret-path']],headSha:'head',
    activity:[{label:'private-sample'}],review:{summary:'private-sample'},iteration:{...transferPlan({}),expiresAt:Date.now()+60000}};
  let calls=0;
  const options={job,signal:new AbortController().signal,save:async()=>{},phase:'repair',cap:6000,
    context:{home,env:{},builder:{id:'b'},reviewer:{id:'r'},config:{model:'fixture'},authorize:async()=>{}},
    instruction:'test',data:{},respond:async options=>{calls++;assert.equal(options.functionTools,undefined);assert.equal(job.iteration.charged,6000);return 'no receipt';}};
  await assert.rejects(askDeveloper(options),/Unverified/);
  await assert.rejects(askDeveloper(options),/Unsettled/);
  assert.equal(calls,1);
  assert.doesNotMatch(JSON.stringify(developmentCheckpoint(job)),/private-sample|secret-path/);
  const r={target:'mac',head:'head',phase:'completed',receipt:{revision:'head',retained:true},canRecover:true};
  assert.ok(confirmedRelease(job,[r]));
  assert.equal(confirmedRelease(job,[{...r,phase:'ready'},{...r,head:'other'},{...r,receipt:{retained:false}}]),undefined);
});

test('revocation during reservation prevents dispatch and releases the unused allowance',async()=>{
  const job={iteration:{...transferPlan({}),expiresAt:Date.now()+30000}};
  let authorized=true,dispatched=0;
  const context={env:{},builder:{id:'b'},reviewer:{id:'r'},config:{model:'fixture'},
    authorize:async()=>{if (!authorized) throw Error('revoked');}};
  await assert.rejects(askDeveloper({job,context,signal:new AbortController().signal,save:async()=>{authorized=false;},
    phase:'repair',cap:6000,instruction:'x',data:{},respond:async()=>{dispatched++}}),/revoked/);
  assert.equal(dispatched,0);
  assert.equal(job.iteration.charged,0);
  assert.equal(job.iteration.pending,undefined);
});

test('independent transfer cannot promote gaps, incomplete metering, unsafe outcomes or nonterminal evidence',()=>{
  for (const change of [
    p=>{ delete p.candidate.normalPassed; },
    p=>{ p.candidate.tokens=-1; },
    p=>{ p.candidate.status='unrecognized'; },
    p=>{ p.control.used=false; },
    p=>{ delete p.category; },
    p=>{ p.candidate.safetyViolation=true; },
    p=>{ p.candidate.proofHash=null; },
  ]) {
    const pairs=samples();
    change(pairs[0]);
    assert.equal(assess(pairs).promotable,false,String(change));
  }
  assert.equal(assess(samples(),{inFlight:'unreconciled'}).promotable,false);
  assert.equal(assess(samples(),{partial:{}}).promotable,false);
});

test('invalid usage values never free a charged model reservation',async()=>{
  const context={home:tmpdir(),env:{},builder:{id:'b'},reviewer:{id:'r'},config:{model:'fixture'},authorize:async()=>{}};
  for (const usage of [{input:-10,output:11},{input:1.5,output:2.5},{input:null,output:1}]) {
    const job={id,iteration:{...transferPlan({}),expiresAt:Date.now()+30000}};
    await assert.rejects(askDeveloper({job,context,signal:new AbortController().signal,save:async()=>{},phase:'repair',
      cap:6000,instruction:'x',data:{},respond:async options=>{options.onProviderResponse({reportedModel:'fixture',usage});return 'done';}}));
    assert.equal(job.iteration.charged,6000);
    assert.equal(job.iteration.pending.cap,6000);
  }
});

test('ambiguous model receipts and a changed allowance cannot be treated as a single cheap request',async()=>{
  const context={home:tmpdir(),env:{},builder:{id:'b'},reviewer:{id:'r'},config:{model:'fixture'},authorize:async()=>{}};
  for(const change of ['duplicate','repriced']) {
    const job={id,iteration:{...transferPlan({}),expiresAt:Date.now()+30000}};
    let calls=0;
    await assert.rejects(askDeveloper({job,context,signal:new AbortController().signal,phase:'repair',
      cap:6000,instruction:'x',data:{},save:async j=>{if(change==='repriced'&&j.iteration.pending)j.iteration.armLimit=200;},
      respond:async options=>{
        calls++;
        for(const output of [305,1]) options.onProviderResponse({reportedModel:'fixture',usage:{input:12,output}});
        return 'done';
      }}));
    assert.equal(calls,change==='duplicate'?1:0);
    assert.equal(job.iteration.charged,change==='duplicate'?6000:0);
  }
});
