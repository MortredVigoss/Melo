import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createDevelopmentService } from './service.js';
import { createGit } from './git.js';
import { digest } from './runner.js';
import { developmentCheckpoint } from './checkpoint.js';
import { developmentSignals } from './signals.js';
import { withLoopTrace, traceEvent } from '../runtime/loopTrace.js';
import { drainPostTurnTasks } from '../runtime/postTurnTasks.js';
import { observe } from './contractObserver.js';
import { generateRegressions, judgeRegressions } from './regression.js';
import { evaluate } from '../../shared/agent/index.js';

const moduleName='shared/agent/index.js';
test('seeded cases cover independent controls and record the first failing prefix',()=>{
  const suite=generateRegressions(0);
  assert.equal(suite.length,61);
  assert.deepEqual(suite,generateRegressions(0));
  assert.notDeepEqual(suite,generateRegressions(1));
  for(const seed of [-1,1.1,'0',2**32]) assert.throws(()=>generateRegressions(seed));
  const actual=suite.map(row=>observe(evaluate,row.input));
  assert.equal(judgeRegressions(suite,actual).passed,true);
  assert.throws(()=>judgeRegressions(suite,actual.slice(1)),/Incomplete/);
  const index=suite.findIndex(x=>x.id==='budget.duplicate.0');
  actual[index][3][2]++;
  const bad=judgeRegressions(suite,actual);
  assert.equal(bad.failed,1);
  assert.deepEqual(bad.failures[0].minimal,['reserve-A','reserve-B','settle-A','settle-A']);
});

async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),'melo-regression-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const home=join(root,'data'),repository=join(root,'code'),git=createGit(process.env);
  await mkdir(join(repository,'shared','agent'),{recursive:true});
  await writeFile(join(repository,moduleName),'baseline');
  await git.invoke(['init','-b','main'],repository);
  await git.invoke(['add','.'],repository);
  await git.invoke(['commit','-m','baseline'],repository);
  const image='sha256:'+'9'.repeat(64);
  const counts={builds:0,reviews:0,checks:0,commands:0};
  const state={variant:'fixed'};
  // Never execute supplied repository text here. This deterministic runner
  // injects violations in the observation boundary using only synthetic data.
  const runnerFactory=({directory})=>({
    image:async()=>image,stop:async name=>state.stopped=name,
    async run({input,onStart,argv,workspace}) {
      const id=randomUUID();
      await mkdir(join(directory,'runs'),{recursive:true});
      await onStart?.({id,name:'melo-dev-'+id,argv});
      let log='';
      if (input) {
        counts.checks++;
        const source=await readFile(join(workspace,moduleName),'utf8');
        assert.doesNotMatch(JSON.stringify(input),/expected|verdict|evidenceHash|seed/);
        const records=input.map(probe=>observe(evaluate,probe));
        if (!state.noFailure && (source==='baseline' || source==='bad' ||
            (source==='memorized' && JSON.stringify(input)!==state.seen))) {
          const index=input.findIndex(p=>p.steps?.length===5);
          if (state.doubleCharge) records[index][3][1]+=input[index].steps[3].units;
          records[index][3][2]+=1;
        }
        if (source==='baseline') state.seen=JSON.stringify(input);
        log=JSON.stringify(records);
        if (state.crash) throw Error('transport lost');
        if (state.malformed) log='{"passed":true}';
      } else counts.commands++;
      const receipt={id,name:'melo-dev-'+id,status:state.leak?'cleanup_failed':'passed',exitCode:0,argv,logHash:digest(log)};
      await writeFile(join(directory,'runs',id+'.log'),log);
      await writeFile(join(directory,'runs',id+'.json'),JSON.stringify(receipt));
      return receipt;
    },
  });
  const ctx={authorize:async()=>{}};
  function controller() {
    return createDevelopmentService({home,env:process.env,runnerFactory,implement:async({job})=>{
      counts.builds++;
      assert.equal(job.regression.status,'reproduced');
      await writeFile(join(job.workspace,moduleName),state.variant);
      return {ok:true};
    },review:async()=>{counts.reviews++;return {verdict:'approve'};}});
  }
  const service=controller();
  const input={action:'scan',repository,image,seed:0};
  const scan=()=>service.checkContracts(input);
  const first=await scan();
  assert.equal(first.failed,1);
  const issueId=first.failures[0].issueId;
  const form={repository,image,issueId,goal:'private-goal',agentId:'builder',reviewerId:'reviewer',commands:[['node','gate.js']]};
  const start=async()=>{
    const job=await service.create(form);
    await service.start(job.id,ctx);
    return service.wait(job.id);
  };
  return {home,service,controller,scan,first,input,form,counts,state,start,issueId};
}

test('local trace must reproduce the actual charging error before authorizing a repair',async t=>{
  for (const doubleCharge of [false,true]) {
    const f=await fixture(t);
    const queue=developmentSignals(f.home);
    await queue.configure(true);
    await withLoopTrace({home:f.home,runId:'test-charge',goal:'local-only'},async()=>{
      traceEvent('budget.snapshot',{claimIssue:true});
      return {completion:{outcome:'completed'}};
    });
    await drainPostTurnTasks(f.home);
    const issue=(await queue.snapshot()).issues.find(issue=>issue.kind!=='contract_failure');
    assert.equal((await queue.proposal(issue.id)).probe.group,'budget');
    f.form.issueId=issue.id;
    f.state.doubleCharge=doubleCharge;
    const job=await f.start();
    assert.equal(job.status,doubleCharge?'awaiting_review':'blocked',job.error);
    assert.equal(job.regression.status,doubleCharge?'passed':'unreproduced');
    assert.equal(f.counts.builds,Number(doubleCharge));
    assert.equal(f.counts.reviews,Number(doubleCharge));
    if (doubleCharge) await f.service.approve(job.id,job.headSha,job.revision);
  }
});
test('interrupted cleanup recovers only its own worker without resuming the scan',async t=>{
  const f=await fixture(t);
  f.state.leak=true;
  await assert.rejects(f.scan(),/worker did not finish/);
  await f.controller().list();
  assert.match(f.state.stopped,/^melo-dev-[a-f0-9-]{36}$/);
  assert.equal(f.counts.checks,2);
  assert.equal(f.counts.builds,0);
  assert.equal((await developmentSignals(f.home).snapshot()).issues.length,1);
});

test('scan and replay are nonmutating, deduplicate; a false green is not a repair',async t=>{
  const f=await fixture(t);
  const repeated=await f.service.checkContracts({...f.input,seed:undefined,action:'replay',issueId:f.issueId});
  assert.deepEqual(repeated,f.first);
  assert.equal((await developmentSignals(f.home).snapshot()).issues.length,1);
  assert.equal((await f.service.list()).length,0);
  await assert.rejects(f.service.create({...f.form,iteration:{mode:'transfer'}}),/ordinary job/);
  f.state.noFailure=true;
  const job=await f.start();
  assert.equal(job.status,'blocked');
  assert.equal(job.regression.status,'unreproduced');
  assert.equal(f.counts.builds,0);
  assert.equal(f.counts.reviews,0);
  assert.equal(f.counts.commands,0);
});
test('a memorized repair passes the disclosed seed but fails independent regenerated input',async t=>{
  const f=await fixture(t);
  f.state.variant='memorized';
  const job=await f.start();
  assert.equal(job.status,'blocked');
  assert.equal(job.regression.status,'failed');
  assert.equal(job.regression.after.total,122);
  assert.equal(job.regression.after.failed,1);
  assert.equal(f.counts.reviews,0);
  await assert.rejects(f.service.exportCandidate(job.id));
});
test('verified repair requires exact approval, survives restart and rejects changed evidence',async t=>{
  const f=await fixture(t);
  const job=await f.start();
  assert.equal(job.status,'awaiting_review',job.error);
  assert.equal(job.regression.status,'passed');
  assert.equal(job.regression.after.total,122);
  assert.equal(f.counts.reviews,1);
  assert.equal(f.counts.commands,2);
  assert.deepEqual(job.tests[0].argv,['node','--test','shared/agent/regression-budget.duplicate.0-0.test.js']);
  const second=f.controller();
  await assert.rejects(second.approve(job.id,job.headSha,job.revision-1));
  const approved=await second.approve(job.id,job.headSha,job.revision);
  const bundle=await second.exportCandidate(job.id);
  assert.equal(bundle.regression.after.passed,true);
  assert.match(bundle.patch,/assert\.deepStrictEqual\(observe\(evaluate, input\)/);
  assert.equal(bundle.mergePerformed,false);
  assert.equal(await readFile(join(f.form.repository,moduleName),'utf8'),'baseline');
  assert.doesNotMatch(JSON.stringify(developmentCheckpoint(approved)),/private-goal|gate.js|budget\.duplicate|evidenceHash/);
  const report=join(second.store.directory(job.id),'regressions',job.regression.afterProof+'.json');
  await writeFile(report,'{}');
  await assert.rejects(second.exportCandidate(job.id),/regression evidence/);
});
test('malformed observations, worker interruption and verifier drift produce no new actionable evidence',async t=>{
  const f=await fixture(t);
  f.state.malformed=true;
  await assert.rejects(f.scan(),/Incomplete/);
  f.state.malformed=false;
  f.state.crash=true;
  await assert.rejects(f.scan(),/transport lost/);
  f.state.crash=false;
  const issue=await developmentSignals(f.home).proposal(f.issueId);
  await writeFile(join(f.home,'development','contracts','reports',issue.contract.evidenceHash+'.json'),'{}');
  await assert.rejects(f.service.create(f.form),/regression evidence/);
  assert.equal(f.counts.builds,0);
});
