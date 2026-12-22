import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {ciChangedPaths,ciJobs,failureReport,fileCosts,linuxShardPlan,linuxShards,parseShard,shardFiles} from './ci-test-plan.js';
import {planTests} from './test-plan.js';
import {discoverRunnableTests} from './test-discovery.js';
import {dailyStages} from './test-stages.js';

test('CI docs use local selection and start no expensive product jobs; runtime docs fail closed',()=>{
  const files=['src/safety/identity.test.js','desktop-ui/chat.test.js'];
  assert.deepEqual(ciJobs(planTests(['README.md','docs/plan.md'],files)),{linux:false,swift:false,safety:false,android:false,full:false,replay:false});
  for(const path of ['skills/example/SKILL.md','src/state/stateStore.js','package.json','scripts/ci-test-plan.js']) {
    const jobs=ciJobs(planTests([path],files));
    for(const key of ['linux','swift','safety','android','full'])assert.equal(jobs[key],true,`${path}: ${key}`);
  }
  // Linux skips the native shell tests, so a change to one alone still needs the macOS job.
  const nativeFiles=['scripts/native-shutdown.test.js','scripts/desktop-server-lifecycle.test.js'];
  for(const path of nativeFiles)assert.equal(ciJobs(planTests([path],nativeFiles)).swift,true,path);
});

test('CI range includes entire push, PR merge base and both sides of rename; missing history widens',async()=>{
  const root=await mkdtemp(join(tmpdir(),'melo-ci-range-'));
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',stdio:'pipe'}).trim();
  try {
    git('init');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
    await writeFile(join(root,'old.js'),'one');git('add','old.js');git('commit','-m','base');const base=git('rev-parse','HEAD');
    git('mv','old.js','new.js');git('commit','-m','rename');
    await writeFile(join(root,'README.md'),'new');git('add','README.md');git('commit','-m','docs');
    for(const [kind,event] of [['push',{before:base}],['pull_request',{pull_request:{base:{sha:base}}}]])assert.deepEqual(ciChangedPaths(root,kind,event).sort(),['README.md','new.js','old.js']);
    for(const [kind,event] of [['push',{before:'0'.repeat(40)}],['push',{before:'f'.repeat(40)}],['workflow_dispatch',{}]])assert.deepEqual(ciChangedPaths(root,kind,event),['package.json']);
  } finally {await rm(root,{recursive:true,force:true});}
});

test('each CI workflow plans before setup and propagates plan failure into existing gates',async()=>{
  for(const name of ['verification','file-safety','android']) {
    const source=await readFile(new URL(`../.github/workflows/${name}.yml`,import.meta.url),'utf8');
    assert.match(source,/run: node scripts\/ci-test-plan.js/);
    assert.match(source,/needs: plan/);
    assert.match(source,/always\(\) && \(needs.plan.result != 'success'/);
    assert.match(source,/test "\$\{\{ needs.plan.result \}\}" = success/);
    assert.match(source,/fetch-depth: 0/);
    assert.doesNotMatch(source,/continue-on-error/);
    if(name==='verification') {
      // Each machine gets its own share, reports even when another one failed,
      // and uploads under its own name.
      assert.match(source,/shard: \$\{\{ fromJSON\(needs\.plan\.outputs\.linuxShards \|\| '\["1\/1"\]'\) \}\}/);
      assert.match(source,/fail-fast: false/);
      assert.match(source,/ci-test-plan\.js linux "\$SHARD"/);
      assert.match(source,/name: linux-verification-\$\{\{ strategy\.job-index \}\}/);
    }
    assert.match(source,/cancel-in-progress: true/);
  }
});

test('a full Linux run is split over machines without losing or repeating a file or a stage',async()=>{
  const root=process.cwd();
  const {files}=await discoverRunnableTests(root);
  const plan=planTests(['package.json'],files);
  const {heavyCount,costs}=await fileCosts(root,plan.files);
  const shards=linuxShards(heavyCount);
  assert.equal(shards.length,3);
  const plans=await Promise.all(shards.map(value=>linuxShardPlan(root,plan,parseShard(value))));
  assert.deepEqual(plans.flatMap(shard=>shard.files).sort(),[...plan.files].sort());
  // Every check outside the JS regression runs once, on the first machine.
  const stages=value=>dailyStages({...value,docs:[],android:false,swift:false}).map(stage=>stage.label);
  assert.deepEqual(stages(plans[0]),stages(plan));
  for(const shard of plans.slice(1))assert.deepEqual(stages(shard),['JS 回归']);
  // No machine is left with most of the browser work.
  const load=plans.map(shard=>shard.files.reduce((sum,file)=>sum+costs.get(file),0));
  assert.ok(Math.max(...load)<load.reduce((a,b)=>a+b)/2,load.join(' '));
});

test('a small change stays on one machine and a bad shard is refused',()=>{
  assert.deepEqual(linuxShards(0),['1/1']);
  assert.deepEqual(linuxShards(8),['1/1']);
  assert.deepEqual(linuxShards(9),['1/3','2/3','3/3']);
  assert.deepEqual(parseShard(),{index:0,count:1});
  assert.deepEqual(parseShard('2/3'),{index:1,count:3});
  for(const value of ['0/3','4/3','1','a/b','1/3x'])assert.throws(()=>parseShard(value),/index\/count/);
  assert.deepEqual(shardFiles(new Map([['a',5],['b',4],['c',1]]),2),[['a'],['b','c']]);
  assert.deepEqual(shardFiles(new Map([['a',5],['b',4]]),2,20),[[],['a','b']]);
});

test('a failed stage names its tests in the job log',()=>{
  const log=[
    'TAP version 13','not ok 1 - saves 100% of the draft','  ---',"  location: '/work/a.test.js:12:3'","  failureType: 'testCodeFailure'","  error: 'expected one'",'  ...',
    'ok 2 - fine','not ok 3 - second','  ---',"  location: '/work/b.test.js:4:1'","  failureType: 'testCodeFailure'","  error: 'no'",'  ...',
  ].join('\n');
  assert.deepEqual(failureReport(log,'/work'),[
    '::error::failed [a.test.js:12] saves 100%25 of the draft — expected one',
    '::error::failed [b.test.js:4] second — no',
  ]);
  assert.equal(failureReport(log,'/work',1).at(-1),'::error::… and 1 more');
  assert.deepEqual(failureReport('ok 1 - fine','/work'),[]);
});
