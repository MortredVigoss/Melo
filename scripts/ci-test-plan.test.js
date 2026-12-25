import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {ciChangedPaths,ciJobs,failureReport,fileCosts,findTestedRun,linuxJobNames,linuxShardPlan,linuxShards,parseShard,shardFiles,testedProof} from './ci-test-plan.js';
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

test('the proof changes with the files and with what was selected, not with how the range is described',()=>{
  const files=['src/safety/identity.test.js','desktop-ui/chat.test.js'], tree='a'.repeat(40);
  const proof=(paths,at=tree)=>{const plan=planTests(paths,files);return testedProof(at,plan,ciJobs(plan));};
  assert.match(proof(['package.json']),/^tested-a{40}-[a-f0-9]{16}$/);
  assert.equal(proof(['package.json']),proof(['package.json','README.md']));
  assert.notEqual(proof(['package.json']),proof(['desktop-ui/chat.test.js']));
  assert.notEqual(proof(['package.json']),proof(['package.json'],'b'.repeat(40)));
});

// Each poll answers with the next state; the last one repeats.
function lookup(states,overrides={}) {
  const proof=`tested-${'a'.repeat(40)}-${'0'.repeat(16)}`, asked=[];
  let poll=-1, clock=0;
  const job=(name,result)=>({name,status:['queued','in_progress'].includes(result)?result:'completed',conclusion:['queued','in_progress'].includes(result)?null:result});
  const read=async path=>{
    asked.push(path);
    if(path.startsWith('actions/runs?'))poll=Math.min(poll+1,states.length-1);
    const state=states[poll];
    if(path.startsWith('actions/runs?'))return {workflow_runs:state?[{id:7,path:state.path||'.github/workflows/verification.yml',status:state.run||'in_progress',html_url:'run/7'}]:[]};
    if(path.includes('/artifacts'))return {artifacts:state.proof===false?[]:[{name:state.proof||proof}]};
    return {jobs:Object.entries(state.jobs).map(([name,result])=>job(name,result))};
  };
  return {polls:()=>asked.filter(path=>path.startsWith('actions/runs?')).length,run:()=>findTestedRun({read,head:'c'.repeat(40),workflow:'verification.yml',proof,names:['one','two'],
    sleep:async ms=>{clock+=ms;},now:()=>clock,wait:10*60_000,log(){},...overrides})};
}

test('master reuses a pull request run only when every named job passed on the same files',async()=>{
  const plan={'Test impact plan':'success'}, green={...plan,one:'success',two:'success'};
  // Other jobs of that run (here the Mac) may still be going.
  assert.equal((await lookup([{jobs:{...green,mac:'queued'}}]).run()).id,7);
  for(const [why,state] of Object.entries({
    'no run':undefined,
    'another workflow':{path:'.github/workflows/android.yml',jobs:green},
    'other files or another selection':{proof:`tested-${'b'.repeat(40)}-${'0'.repeat(16)}`,jobs:green},
    'no proof although the plan ended':{proof:false,jobs:green},
    'a failed job':{jobs:{...plan,one:'failure',two:'in_progress'}},
    'a cancelled job':{jobs:{...plan,one:'success',two:'cancelled'}},
    'a skipped job':{jobs:{...plan,one:'success',two:'skipped'}},
    'a missing job in an ended run':{run:'completed',jobs:{...plan,one:'success'}},
  })) {
    const check=lookup([state]);
    assert.equal(await check.run(),null,why);
    assert.equal(check.polls(),1,`${why}: must not wait`);
  }
  assert.equal(await lookup([{jobs:green}],{names:[]}).run(),null);
});

test('master waits for a pull request run that is still going, but not for ever',async()=>{
  const plan={'Test impact plan':'success'};
  const states=[{proof:false,jobs:{'Test impact plan':'in_progress'}},{jobs:plan},{jobs:{...plan,one:'success',two:'in_progress'}}];
  assert.equal((await lookup([...states,{jobs:{...plan,one:'success',two:'success'}}]).run()).id,7);
  assert.equal(await lookup([...states,{jobs:{...plan,one:'success',two:'failure'}}]).run(),null);
  assert.equal(await lookup([...states,{run:'completed',jobs:{...plan,one:'success',two:'cancelled'}}]).run(),null);
  const stuck=lookup([{jobs:{...plan,one:'queued',two:'queued'}}]);
  assert.equal(await stuck.run(),null);
  assert.equal(stuck.polls(),11);
});

test('workflows skip on master only through a reused result, and never cancel a master run',async()=>{
  const read=name=>readFile(new URL(`../.github/workflows/${name}.yml`,import.meta.url),'utf8');
  const [verification,android,ios,safety]=await Promise.all(['verification','android','ios-ui','file-safety'].map(read));
  for(const [name,source] of Object.entries({verification,android,ios,safety})) {
    assert.match(source,/github\.ref == 'refs\/heads\/master'[^\n]*&& github\.run_id \|\| github\.ref/,name);
    assert.match(source,/permissions:\n  contents: read\n(?! )/,name);
  }
  // The names looked up are the names the jobs carry.
  assert.deepEqual(linuxJobNames(['1/1']),['Linux Node, HTTP and browser (1/1)']);
  assert.match(verification,/name: Linux Node, HTTP and browser \(\$\{\{ matrix\.shard \}\}\)/);
  assert.match(android,/JOBS: '\["android","android emulator \(core flows\)"\]'/);
  assert.match(android,/\n  android:\n/);assert.match(android,/'android emulator \(core flows\)'/);
  assert.match(ios,/reuse ios-ui\.yml "\$PROOF" '\["Save a connection, reopen, chat"\]'/);
  assert.match(ios,/\n    name: Save a connection, reopen, chat\n/);
  for(const [name,source,guards] of [['verification',verification,1],['android',android,2],['ios',ios,1]]) {
    assert.match(source,/name: Test impact plan/,name);
    assert.match(source,/if: github\.event_name == 'pull_request'\n        with:\n          name: \$\{\{ steps\.\w+\.outputs\.proof \}\}/,name);
    assert.equal(source.split(".outputs.tested != 'true'").length-1,guards,name);
  }
  // The Mac job always runs on master: it saves the compiler cache for later pull requests.
  const mac=verification.slice(verification.indexOf('\n  swift:'));
  // Only a run whose files already passed on a Mac may give way to a newer one.
  assert.match(mac,/needs: \[plan, reuseMac\]\n    if: \$\{\{ always\(\) && \([^\n]*\) \}\}\n    name: macOS Swift and shared rendering\n/);
  assert.doesNotMatch(mac.match(/\n    if: [^\n]*/)[0],/reuseMac/);
  assert.match(mac,/group: swift-\$\{\{ needs\.reuseMac\.outputs\.tested == 'true' && 'master-cache' \|\| github\.run_id \}\}\n      cancel-in-progress: false/);
  assert.match(verification,/JOBS: '\["macOS Swift and shared rendering"\]'/);
  assert.match(mac,/needs\.plan\.outputs\.safety == 'true'/);
  // It is also the only place where macOS file safety runs, after the short shell tests and before Swift.
  const order=['ci-test-plan.js shell','src/safety/*.test.js src/tools/builtins/phase2a.fileTools.test.js','ci-test-plan.js swift','xcodebuild -project','actions/cache/save'].map(text=>mac.indexOf(text));
  assert.ok(order.every((at,index)=>at>0&&(!index||at>order[index-1])),order.join(' '));
  assert.match(safety,/node --test src\/safety\/\*\.test\.js src\/tools\/builtins\/phase2a\.fileTools\.test\.js/);
});
