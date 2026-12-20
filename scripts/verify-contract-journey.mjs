// Real private Git, agent tools, Docker and evidence. The two agents and the
// user approval below are deterministic fixtures. No credential or remote.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGit } from '../src/development/git.js';
import { createDevelopmentService } from '../src/development/service.js';
import { createDevelopmentAgents } from '../src/development/agent.js';
import { recommendedCapabilities } from '../src/domain/agent/capabilities.js';
import { localDocker } from './local-development-docker.mjs';

const host=await localDocker();
const root=await mkdtemp(join(tmpdir(),'melo-replay-'));
const home=join(root,'home'), repository=join(root,'repository');
const source=fileURLToPath(new URL('../',import.meta.url));
const image=process.env.MELO_CONTRACT_TEST_IMAGE || 'node:22-bookworm';
const git=createGit(process.env);
const path='shared/agent/turnLifecycle.js';
const fixed='const resume = bindingMatches === true && authorized === true && explicitResume === true;';
const broken='const resume = authorized === true && explicitResume === true;';
const env={PATH:process.env.PATH,HOME:root,DOCKER_HOST:host,MELO_HOME:home,MELO_TEST_MODE:'1'};
const calls=[];
const agents=createDevelopmentAgents({run:async ({extraTools,roleId})=>{
  calls.push(roleId);
  const tool=id=>extraTools.find(t=>t.id===id);
  const read=async path=>JSON.parse((await tool('candidate_read').run({path,limit:50000})).output);
  const evidence=await read('@evidence');
  assert.equal(evidence.regression.caseId,'recovery.6');
  const file=await read(path);
  if (roleId==='builder') {
    assert.equal(evidence.regression.status,'reproduced');
    assert.ok(file.content.includes(broken));
    assert.ok((await tool('candidate_edit').run({path,expectedHash:file.hash,before:broken,after:fixed})).ok);
    return {ok:true};
  }
  assert.equal(roleId,'reviewer');
  assert.deepEqual(extraTools.map(t=>t.id),['candidate_read']);
  assert.equal(evidence.regression.status,'passed');
  assert.ok(file.content.includes(fixed));
  assert.ok(evidence.tests.length===2 && evidence.tests.every(t=>t.status==='passed'));
  return {ok:true,output:JSON.stringify({status:'completed',review:'approve',
    conclusion:'The binding guard is restored.',evidence:[path],unfinished:[]})};
}});
const service=createDevelopmentService({home,env,...agents});
try {
  const base=await git.invoke(['rev-parse','HEAD'],source);
  const paths=await git.invoke(['ls-tree','-r','--name-only',base,'--','shared/agent','src/shared'],source);
  for (const file of paths.split('\n')) {
    if (!file.endsWith('.js') || file.endsWith('.test.js') || file.includes('/dist/')) continue;
    const original=await git.invoke(['show',base+':'+file],source,{},{raw:true});
    if (file===path) assert.equal(original.split(fixed).length,2);
    await mkdir(dirname(join(repository,file)),{recursive:true});
    await writeFile(join(repository,file),file===path?original.replace(fixed,broken):original);
  }
  await writeFile(join(repository,'package.json'),'{"type":"module"}');
  await git.invoke(['init','-b','main'],repository);
  await git.invoke(['add','.'],repository);
  await git.invoke(['commit','-m','Fixture with one missing recovery guard'],repository);
  const input={action:'scan',seed:17129,repository,image};
  const scan=await service.checkContracts(input);
  assert.equal(scan.failed,1);
  assert.equal(scan.failures[0].id,'recovery.6');
  const {issueId}=scan.failures[0];
  assert.deepEqual(await service.checkContracts({action:'replay',issueId,repository,image}),scan);
  const job=await service.create({repository,image,issueId,goal:'Restore the recovery guard',
    agentId:'builder',reviewerId:'reviewer',commands:[['node','--check',path]]});
  const profile=id=>({id,capabilities:recommendedCapabilities(id)});
  await service.start(job.id,{home,env,config:{model:'fixture'},authorize:async()=>{},
    builder:profile('builder'),reviewer:profile('reviewer')});
  const checked=await service.wait(job.id);
  assert.equal(checked.status,'awaiting_review',checked.error);
  assert.deepEqual(calls,['builder','reviewer']);
  assert.deepEqual(checked.regression.before,{total:61,failed:1,passed:false});
  assert.deepEqual(checked.regression.after,{total:122,failed:0,passed:true});
  await assert.rejects(service.exportCandidate(job.id));
  await assert.rejects(service.approve(job.id,checked.headSha,checked.revision-1));
  await service.approve(job.id,checked.headSha,checked.revision);
  const bundle=await service.exportCandidate(job.id);
  assert.equal(bundle.mergePerformed,false);
  assert.match(bundle.patch,/regression-recovery\.6-17129\.test\.js/);
  assert.equal(await git.invoke(['status','--porcelain'],repository),'');
  assert.ok((await readFile(join(repository,path),'utf8')).includes(broken));
  await writeFile(join(service.store.directory(job.id),'regressions',checked.regression.afterProof+'.json'),'{}');
  await assert.rejects(service.exportCandidate(job.id),/regression evidence/);
  console.log(JSON.stringify({case:scan.failures[0].id,seed:scan.seed,matchedReplay:true,
    before:checked.regression.before,after:checked.regression.after,realContainerTests:bundle.tests.length,
    scriptedRoles:calls,earlyExportBlocked:true,staleApprovalBlocked:true,tamperingBlocked:true,
    patchIncludesTest:true,sourceUnchanged:true}));
} finally {
  await service.shutdown();
  await rm(root,{recursive:true,force:true});
}
