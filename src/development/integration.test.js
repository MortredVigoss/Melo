import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, writeFile, readFile, rm, readdir, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createGit } from './git.js';
import { digest } from './runner.js';
import { integrateCandidate } from './integration.js';

async function fixture(t) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'melo-integration-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const repository=join(root,'source repo'), remote=join(root,'bare remote.git'), id='dev_'+randomUUID();
  const dir=join(root,'development',id), env={HOME:root,PATH:process.env.PATH,MELO_TEST_MODE:'1'};
  const git=createGit(env);
  const local=args=>git.invoke(args,repository);
  const remoteHead=()=>git.invoke(['rev-parse','refs/heads/main'],remote);
  await mkdir(repository);
  await local(['init','-b','main']);
  await writeFile(join(repository,'subject.txt'),'original');
  await local(['add','subject.txt']);
  await local(['commit','-m','start']);
  await local(['clone','--bare','--',repository,remote]);
  await local(['remote','add','origin',remote]);
  const job={id,goal:'fixture',repository,branch:'main',baseSha:await local(['rev-parse','HEAD']),status:'awaiting_merge',
    image:'sha256:'+'b'.repeat(64),workspace:join(dir,'candidate'),gitDir:join(dir,'git')};
  await git.checkout(job);
  await writeFile(join(job.workspace,'subject.txt'),'candidate');
  Object.assign(job,await git.snapshot(job));
  const approvals=[],saved=[],runs=[];
  const runner={async run(options) {
    runs.push(options.argv);
    assert.equal(options.image,job.image);
    assert.equal(options.collectChanges,false);
    assert.notEqual(options.workspace,job.workspace);
    assert.notEqual(options.workspace,repository);
    assert.equal(await readFile(join(options.workspace,'subject.txt'),'utf8'),'candidate');
    assert.equal(await git.privateGit(options,['rev-parse','HEAD']),job.headSha);
    const receipt={id:randomUUID(),image:job.image,argv:options.argv,status:'passed',exitCode:0,logHash:digest('passed')};
    await mkdir(join(dir,'runs'),{recursive:true});
    await writeFile(join(dir,'runs',receipt.id+'.json'),JSON.stringify(receipt));
    await writeFile(join(dir,'runs',receipt.id+'.log'),'passed');
    return receipt;
  }};
  const call=(operation,overrides={})=>integrateCandidate({job,operation,env,runner,directory:dir,
    verify:async()=>assert.equal(await git.tree(job),job.treeSha),
    save:async row=>saved.push(structuredClone(row.integration)),
    confirm:async plan=>{approvals.push(plan);return true;},...overrides});
  return {root,dir,remote,repository,local,remoteHead,job,git,runner,approvals,saved,runs,call};
}

test('only the approved immutable SHA is fast-forwarded, followed by a separate confirmed push and readback',async t=>{
  const f=await fixture(t), {job}=f;
  await assert.rejects(f.call('push'),/Merge/);
  await assert.rejects(f.call('merge',{confirm:undefined}),/Native desktop/);
  await assert.rejects(f.call('merge',{confirm:async()=>false}),/declined/);
  assert.equal(f.runs.length,0);
  assert.equal((await f.call('merge')).merged,job.headSha);
  assert.equal(await f.local(['rev-parse','HEAD']),job.headSha);
  assert.equal(await f.remoteHead(),job.baseSha);
  assert.deepEqual(f.runs,[['npm','test','--','--base',job.baseSha]]);
  assert.ok(!(await readdir(f.dir)).some(file=>file.startsWith('integration-')));
  await assert.rejects(f.call('push',{confirm:async()=>false}),/declined/);
  assert.equal(await f.remoteHead(),job.baseSha);
  assert.equal((await f.call('push')).pushed,job.headSha);
  assert.equal(await f.remoteHead(),job.headSha);
  await f.call('merge');
  await f.call('push');
  assert.deepEqual(f.approvals.map(p=>p.operation),['merge','push']);
  assert.equal(f.approvals[1].remote,f.remote);
  assert.equal(f.approvals[1].headSha,job.headSha);
  assert.equal(f.saved[0].pending.operation,'merge');
  assert.equal(f.saved[2].pending.operation,'push');
});

test('rejects pending trials, retired candidates, a failed gate and dirty or detached checkouts',async t=>{
  const f=await fixture(t), {job}=f;
  job.iteration={role:'initial'};
  await assert.rejects(f.call('merge'),/promoted/);
  job.promotion={valid:true,retiredAt:'revoked',headSha:job.headSha};
  await assert.rejects(f.call('merge'),/promoted/);
  delete job.promotion.retiredAt;
  await assert.rejects(f.call('merge',{runner:{run:async()=>({status:'failed',exitCode:1})}}),/integration checks failed/);
  assert.equal(await f.local(['rev-parse','HEAD']),job.baseSha);
  await assert.rejects(f.call('merge',{confirm:async()=>{
    await writeFile(join(f.repository,'in progress'),'unfinished');
    return true;
  }}),/uncommitted/);
  assert.equal(await readFile(join(f.repository,'in progress'),'utf8'),'unfinished');
  await rm(join(f.repository,'in progress'));
  await f.local(['switch','--detach',job.baseSha]);
  await assert.rejects(f.call('merge'),/symbolic-ref|detached/);
  assert.equal(await f.local(['rev-parse','HEAD']),job.baseSha);
});

test('revocation while native dialog is open prevents the gate, fetch and merge',async t=>{
  const f=await fixture(t);
  let allowed=true;
  await assert.rejects(f.call('merge',{verify:async()=>{ if(!allowed) throw Error('revoked'); },
    confirm:async()=>{allowed=false;return true;}}),/revoked/);
  assert.equal(f.runs.length,0);
  assert.equal(await f.local(['rev-parse','HEAD']),f.job.baseSha);
  assert.equal(await f.remoteHead(),f.job.baseSha);
});

test('interrupted post-action writes reconcile exact Git state and do not dispatch twice',async t=>{
  const f=await fixture(t);
  for (const op of ['merge','push']) {
    let durable;
    await assert.rejects(f.call(op,{save:async job=>{
      if(job.integration.pending)durable=structuredClone(job.integration);
      else throw Error('simulated interruption');
    }}),/simulated interruption/);
    f.job.integration=durable;
    await f.call(op,{confirm:async()=>assert.fail('must only reconcile')});
    assert.equal(f.job.integration[op==='merge'?'merged':'pushed'],f.job.headSha);
    assert.equal(f.job.integration.pending,undefined);
  }
  assert.equal(f.runs.length,1);
  assert.equal(await f.remoteHead(),f.job.headSha);
});

test('changed gate logs or push destination stop before dispatch, credentials stay out of diagnostics',async t=>{
  const f=await fixture(t);
  await f.call('merge');
  await f.local(['remote','set-url','--push','origin','https://user:secret@invalid.example/repo.git']);
  await assert.rejects(f.call('push'),error=>!error.message.includes('secret') && /credentials/.test(error.message));
  await f.local(['remote','set-url','--push','origin',f.remote]);
  await assert.rejects(f.call('push',{confirm:async()=>{
    await f.local(['remote','set-url','--push','origin',f.repository]);
    return true;
  }}),/destination changed/);
  await f.local(['remote','set-url','--push','origin',f.remote]);
  await writeFile(join(f.dir,'runs',f.job.integration.gate.id+'.log'),'tampered');
  await assert.rejects(f.call('push'),/evidence changed/);
  assert.equal(await f.remoteHead(),f.job.baseSha);
});

test('a local pre-push hook remains effective and transport diagnostics stay local',async t=>{
  const f=await fixture(t);
  const hook=join(f.repository,'.git','hooks','pre-push');
  await writeFile(hook,'#!/bin/sh\necho private-debug-marker >&2\nexit 1\n');
  await chmod(hook,0o755);
  await f.call('merge');
  await assert.rejects(f.call('push'),err=>err.message.includes('push') && !err.message.includes('private-debug-marker'));
  assert.equal(await f.remoteHead(),f.job.baseSha);
  assert.ok(!f.job.integration.pushed);
});

test('a foreign managed directory and a change to the configured hooks path cannot be approved',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.call('merge',{directory:f.repository}),/managed/);
  await f.local(['config','core.hooksPath',f.repository]);
  await assert.rejects(f.call('merge'),/active Git hooks/);
  assert.equal(f.approvals.length,0);
  assert.equal(f.runs.length,0);
  assert.equal(await f.local(['rev-parse','HEAD']),f.job.baseSha);
});
