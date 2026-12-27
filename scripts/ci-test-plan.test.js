import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {expandPatterns} from './run-focused-tests.js';
import {appleChecks,cloudSelection,cloudTargets,localAppleResults,needsPhoneUI,ciChangedPaths,ciJobs,failureReport,fileCosts,findTestedRun,linuxJobNames,linuxShardPlan,linuxShards,parseShard,shardFiles,testedProof} from './ci-test-plan.js';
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

const workflow=name=>readFile(new URL('../.github/workflows/'+name+'.yml',import.meta.url),'utf8');

test('one impact plan owns automatic gates, with independent manual and scheduled coverage',async()=>{
  const [main,android,ios,safety]=await Promise.all(['verification','android','ios-ui','file-safety'].map(workflow));
  for(const source of [main,android,ios,safety]) {
    assert.match(source,/permissions:\n  contents: read\n(?! )/);
    assert.match(source,/^  workflow_dispatch:/m);
    assert.doesNotMatch(source,/continue-on-error/);
  }
  assert.match(main,/push:\n    branches: \[master\]\n  pull_request:/);
  assert.equal(main.match(/run: node scripts\/ci-test-plan.js$/gm).length,1);
  assert.match(main,/fetch-depth: 0/);
  assert.match(main,/Reject an incomplete plan before allocating runners/);
  assert.equal(main.split("needs.plan.result == 'success'").length-1,4);
  assert.match(main,/shard: \$\{\{ fromJSON\(needs\.plan\.outputs\.linuxShards\) \}\}/);
  assert.match(main,/fail-fast: false/);
  assert.match(main,/ci-test-plan\.js linux "\$SHARD"/);
  assert.match(main,/name: linux-verification-\$\{\{ strategy\.job-index \}\}/);
  assert.match(main,/^  schedule:/m);
  assert.equal(main.match(/github\.event_name != 'schedule'/g).length,3,'weekly Apple checks do not launch Linux, audit or Android');
  assert.match(main,/uses: \.\/\.github\/workflows\/android\.yml\n    with:\n      planned: true/);
  assert.match(main,/uses: \.\/\.github\/workflows\/ios-ui\.yml/);
  for(const source of [ios,safety])assert.doesNotMatch(source,/^  (push|pull_request):|ci-test-plan\.js/m);
  for(const source of [ios,android])assert.match(source,/^  workflow_call:/m);
  assert.doesNotMatch(android,/^  pull_request:|branches: \[master/m);
  assert.match(android,/branches: \['codex\/mobile-use-features'\]/);
  assert.match(android,/name: Test impact plan\n    if: \$\{\{ !inputs\.planned \}\}/);
  assert.match(android,/run: node scripts\/ci-test-plan\.js/);
  assert.equal(android.split('test "${{ needs.plan.result }}" = success').length-1,2);
  assert.match(android,/run: npm run check:agent-core/);
  assert.match(android,/Standalone Node regressions\n        if: \$\{\{ !inputs\.planned \}\}[\s\S]*npm run test:agent-core/);
  assert.match(android,/run: npm run check:android/);
  assert.match(android,/github\.event_name == 'schedule' \|\| inputs\.suite == 'full'\) && 'connected' \|\| 'core'/);
  assert.match(android,/node scripts\/android\.mjs "\$SUITE"/);
  assert.match(android,/npm run eval:tasks -- --compare/);
  assert.match(safety,/node --test src\/safety\/\*\.test\.js src\/tools\/builtins\/phase2a\.fileTools\.test\.js/);
});

test('Linux covers exactly the old JS union on full and partial selections without changing local plans',async()=>{
  const {files}=await discoverRunnableTests();
  const safety=await expandPatterns(['src/safety/*.test.js','src/tools/builtins/phase2a.fileTools.test.js']);
  const android=await expandPatterns(['shared/agent/*.test.js','shared/agent/interpretation/*.test.js',
    'scripts/android-task-report.test.js','scripts/android-target.test.js','scripts/android-test-results.test.js']);
  for(const [path,extra] of [['package.json',[...safety,...android]],[safety[0],safety],
    ['android/app/src/test/java/Example.kt',android],['README.md',[]],['scripts/ci-test-plan.test.js',[]]]) {
    const local=planTests([path],files), original=structuredClone(local);
    const {plan,jobs}=cloudSelection(local,files);
    assert.deepEqual(local,original);
    assert.deepEqual(plan.files,[...new Set([...original.files,...extra])].sort(),path);
    assert.equal(jobs.linux,Boolean(plan.files.length),path);
    const shards=await Promise.all(['1/3','2/3','3/3'].map(value=>linuxShardPlan(process.cwd(),plan,parseShard(value))));
    assert.deepEqual(shards.flatMap(shard=>shard.files).sort(),plan.files,path);
  }
  const full=planTests(['package.json'],files);
  for(const missing of ['scripts/android-target.test.js','src/tools/builtins/phase2a.fileTools.test.js'])
    assert.throws(()=>cloudSelection(full,files.filter(file=>file!==missing)),/Incomplete/);
  assert.throws(()=>cloudSelection(full,files,{[safety[0]]:{}}),/Incomplete/);
});

test('iPhone selection keeps the app paths and isolates both flows without suppressing failures',async()=>{
  for(const paths of [null,['ios/Melo/App.swift'],['ios/UITests/Test.swift'],['desktop-ui/opening/app.js'],
    ['.github/workflows/ios-ui.yml'],['ios/Tests/a.swift','ios/Melo/Info.plist']])assert.equal(needsPhoneUI(paths),true);
  for(const paths of [[],['ios/Tests/a.swift'],['ios/Melo/notes.md'],['desktop-ui/opening/test.md'],['src/server.js']])
    assert.equal(needsPhoneUI(paths),false);
  const source=await workflow('ios-ui');
  const commands=source.split('\n').filter(line=>line.includes('test-connection-save-ui.py'));
  assert.deepEqual(commands.map(line=>line.split(' --only ').slice(1)),[
    ['testSaveKeyThenReopenAndUseConnection'],['testAQuestionOutlivesARestartAndATappedAnswerGoesOn']]);
  assert.match(source,/id: question\n        if: \$\{\{ !cancelled\(\) && steps\.prepared\.outcome == 'success'/);
  assert.match(source,/failure\(\) \|\| cancelled\(\) \|\| steps\.flow\.outputs\.rerun == 'true' \|\| steps\.question\.outputs\.rerun == 'true'/);
  assert.match(source,/^        run: python3 ios\/scripts\/check-ui-receipts\.py$/m);
  const checker=await readFile(new URL('../ios/scripts/check-ui-receipts.py',import.meta.url),'utf8');
  assert.match(checker,/result != 'Passed' or name not in pending/);
  assert.match(checker,/if not receipts or not all\(ok is True/);
  assert.match(checker,/if pending:\n +raise SystemExit/);
  assert.match(checker,/len\(asked\) != len\(receipts\).*By bike \+ my notes/);
  assert.match(checker,/\['probe', 'chat', 'chat'\]/);
  assert.match(checker,/if len\(args\) != 2:/);
  assert.match(checker,/not run\.is_absolute\(\)/);
  assert.match(checker,/run\.resolve\(\)\.name == 'rerun'.*\(run\/'rerun'\)\.exists\(\)/);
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

test('only a matching direct push can reuse each independently complete Apple result',()=>{
  const head='a'.repeat(40),tree='b'.repeat(40),base='c'.repeat(40),repository='example/repo',now=Date.now();
  const jobs={swift:true,safety:true,replay:true,iphone:true};
  const mac=['nativeShell','swift','iosBuild','macFileSafety','taskReplay'];
  const iphone=['iosBuild','testSaveKeyThenReopenAndUseConnection','testAQuestionOutlivesARestartAndATappedAnswerGoesOn'];
  assert.deepEqual(appleChecks(jobs),{mac,iphone});
  assert.deepEqual(appleChecks({safety:true}),{mac:['macFileSafety'],iphone:[]});
  const checks=Object.fromEntries([...mac,...iphone].map(key=>[key,'passed']));
  const proof=testedProof(tree,planTests(['package.json'],[]),jobs);
  const record={version:1,repository,base,head,tree,proof,verifiedAt:new Date(now-1000).toISOString(),platform:'darwin',status:'passed',checks};
  const env={GITHUB_REPOSITORY:repository,GITHUB_SHA:head,GITHUB_REF:'refs/heads/master',GITHUB_EVENT_NAME:'push',MELO_APPLE_VERIFICATION:JSON.stringify(record)};
  const input={env,event:{before:base,after:head},head,tree,parents:[base],jobs,proof,knownRange:true,now};
  const targets=(patch={},options={})=>cloudTargets({...input,env:{...env,MELO_APPLE_VERIFICATION:JSON.stringify({...record,...patch})},...options});
  const both={mac:true,iphone:true,merge:false};
  assert.deepEqual(targets(),{mac:false,iphone:false,merge:false});
  assert.deepEqual(targets({},{parents:[base,'d'.repeat(40)]}),{...both,merge:true});
  assert.deepEqual(targets({},{parents:[]}),both);
  assert.deepEqual(targets({},{knownRange:false}),both);
  assert.deepEqual(targets({proof:testedProof(tree,planTests(['README.md'],[]),jobs)}),both);
  for(const key of Object.keys(checks))for(const value of [undefined,'skipped','rerun','failed',true])
    assert.deepEqual(targets({checks:{...checks,[key]:value}}),{merge:false,mac:mac.includes(key),iphone:iphone.includes(key)},key);
  for(const patch of [{version:2},{repository:'other/repo'},{base:tree},{tree:base},{head:base},{checks:null},
    {status:'failed'},{platform:'linux'},{verifiedAt:'bad'},{verifiedAt:new Date(now+1).toISOString()},
    {verifiedAt:new Date(now-86400001).toISOString()}])assert.deepEqual(targets(patch),both);
  for(const extra of [{GITHUB_EVENT_NAME:'pull_request'},{GITHUB_EVENT_NAME:'schedule'},{GITHUB_EVENT_NAME:'workflow_dispatch'},
    {GITHUB_REF:'refs/heads/else'},{GITHUB_SHA:tree},{MELO_APPLE_VERIFICATION:undefined},{MELO_APPLE_VERIFICATION:'{'},{MELO_APPLE_VERIFICATION:'null'}])
    assert.deepEqual(targets({},{env:{...env,...extra}}),both);
  assert.deepEqual(localAppleResults({...input,event:{before:base,after:tree}}),{mac:false,iphone:false});
  assert.deepEqual(targets({},{jobs:{safety:true},env:{}}),{merge:false,mac:true,iphone:false});
});

test('only merges look up completed jobs and the matched Mac really skips',async()=>{
  const [verification,android,ios]=await Promise.all(['verification','android','ios-ui'].map(workflow));
  for(const source of [verification,android]) {
    assert.match(source,/github\.ref == 'refs\/heads\/master'[^\n]*&& github\.run_id \|\| github\.ref/);
    assert.match(source,/cancel-in-progress: true/);
  }
  assert.match(verification,/MELO_APPLE_VERIFICATION: .*github.event_name == 'push' && vars\.MELO_APPLE_VERIFICATION/);
  assert.match(verification,/if: github\.event_name == 'pull_request'\n        with:\n          name: \$\{\{ steps\.plan\.outputs\.proof \}\}/);
  assert.match(verification,/run: node scripts\/ci-test-plan\.js reuse verification\.yml "\$PROOF" "\$JOBS"/);
  assert.match(verification,/contents: read\n      actions: read/);
  assert.deepEqual(linuxJobNames(['1/1']),['Linux Node, HTTP and browser (1/1)']);
  assert.match(verification,/name: Linux Node, HTTP and browser \(\$\{\{ matrix\.shard \}\}\)/);
  assert.match(verification,/JOBS: '\["Android \/ android","Android \/ android emulator \(core flows\)"\]'/);
  assert.match(android,/\n  android:\n    name: android\n/);
  assert.match(android,/'android emulator \(core flows\)'/);
  assert.match(verification,/JOBS: '\["iPhone \/ Save a connection, reopen, chat"\]'/);
  assert.match(ios,/\n    name: Save a connection, reopen, chat\n/);
  assert.match(verification,/JOBS: '\["macOS Swift and shared rendering"\]'/);
  for(const [gate,lookup,flag] of [['linux','reuse','linux'],['swift','reuseMac','mac'],['android','reuseAndroid','android'],['iphone','reusePhone','iphone']]) {
    const job=id=>verification.split('\n  '+id+':\n')[1].split(/\n  \w+:\n/)[0];
    assert.ok(job(lookup).includes("needs.plan.outputs.merge == 'true' && needs.plan.outputs."+flag+" == 'true'"),lookup);
    const condition=job(gate).split('\n').find(line=>line.startsWith('    if:'));
    assert.ok(job(gate).includes('needs: [plan, '+lookup+']'));
    assert.ok(condition.includes('!cancelled()')&&condition.includes('needs.plan.result'));
    assert.ok(condition.includes("needs.plan.outputs."+flag+" == 'true' && needs."+lookup+".outputs.tested != 'true'"),gate);
  }
  const mac=verification.slice(verification.indexOf('\n  swift:'));
  assert.match(mac,/name: macOS Swift and shared rendering/);
  assert.match(mac,/needs\.plan\.outputs\.safety == 'true'/);
  const order=['ci-test-plan.js shell','src/safety/*.test.js src/tools/builtins/phase2a.fileTools.test.js','ci-test-plan.js swift','xcodebuild -project','actions/cache/save'].map(text=>mac.indexOf(text));
  assert.ok(order.every((at,index)=>at>0&&(!index||at>order[index-1])),order.join(' '));
});
