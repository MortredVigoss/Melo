import test from 'node:test';
import assert from 'node:assert/strict';
import {verifiedFiles,swiftPassed,validIntegration} from './ci-apple-receipt.js';
import {pushTarget,publicReceipt,publish} from './ci-apple-pre-push.mjs';
import {cloudSelection,appleChecks,cloudTargets,testedProof,selectionDigest} from './ci-test-plan.js';
import {planTests} from './test-plan.js';
import {discoverRunnableTests} from './test-discovery.js';

const base='a'.repeat(40),head='b'.repeat(40),tree='c'.repeat(40),source='d'.repeat(64);
const repository='MortredVigoss/Melo',origin=new URL(repository+'.git','https://github.com').href;
const update='HEAD '+head+' refs/heads/master '+base+'\n';

test('publish only for one real update of the expected upstream primary branch',()=>{
  assert.deepEqual(pushTarget('origin',origin,update),{head,base});
  for(const text of ['',update+update,update.replace('master','next'),update.replace(head,'0'.repeat(40)),
    update.replace(base,'0'.repeat(40)),update.replace(head,base),update.trim()+' extra'])
    assert.equal(pushTarget('origin',origin,text),null);
  for(const url of [origin+'/other',origin.replace('github.com','github.com.invalid'),origin.replace('https','http'),origin+'?wrong=1'])
    assert.equal(pushTarget('origin',url,update),null);
  assert.equal(pushTarget('fork',origin,update),null);
});

test('only a completed stable Mac integration can create local evidence',()=>{
  const input={tier:'integration',ok:true,platform:{name:'darwin',skipped:[]},flaky:null,notRun:[],browserNotRun:[],
    planned:['Swift 回归'],stages:[{label:'Swift 回归',code:0}],evidence:{base,before:source,after:source}};
  assert.equal(validIntegration(input,source,base),true);
  for(const patch of [{ok:false},{tier:'quick'},{platform:{name:'linux',skipped:[]}},{platform:{name:'darwin',skipped:['JS']}},
    {evidence:{base,before:source,after:'changed'}},{flaky:{passed:true}},{stages:[]},{stages:[{label:'Swift 回归',code:1}]},
    {browserNotRun:['x']},{notRun:['Swift 回归']},{js:{fail:1}},{js:{cancelled:1}}])
    assert.equal(validIntegration({...input,...patch},source,base),false);
  assert.equal(validIntegration(input,source,head),false);
});

test('TAP verification recognizes only the actual Linux-only assertion and rejects missing or ambiguous results',()=>{
  const file='src/safety/commandSandbox.test.js';
  const log='# file '+file+'\nok 1 - other\nok 2 - a command cannot read the variables of Melo\'s own process # SKIP Linux only\n'+
    '# tests 2\n# pass 1\n# skipped 1\n# file-time 17 0 light '+file+'\n# tests 6000\n# pass 5999';
  assert.deepEqual([...verifiedFiles(log)],[file]);
  for(const wrong of [log.replaceAll(file,'other.js'),log.replace('Linux only','unavailable'),log.replace('cannot','can'),
    log.replace('17 0','17 1'),log.replace('# skipped 1','# skipped 2'),log.replace('# pass 1','# pass 0'),log+'\n'+log])
    assert.equal(verifiedFiles(wrong).size,0);
  const swift='driver 1 main: cached compile; running tests\nOther: compiled; running tests\nAll 2 Swift suites passed;';
  assert.equal(swiftPassed(swift,['main','Other']),true);
  for(const text of [swift.replace('Other','main'),swift.replace('2 Swift','1 Swift'),'2 Swift suites ready; not run'])
    assert.equal(swiftPassed(text,['main','Other']),false);
});

test('only allowlisted checks leave the Mac, with the same proof the push plan expects',async()=>{
  const {files}=await discoverRunnableTests();
  const {plan,jobs}=cloudSelection(planTests(['package.json'],files),files);
  jobs.iphone=true;
  const required=appleChecks(jobs);
  const checks=Object.fromEntries([...required.mac,...required.iphone].map(key=>[key,'passed']));
  const now=Date.now(),identity={head,tree,base,source};
  const record={base,source,platform:'darwin',version:1,status:'passed',completed:now,selection:selectionDigest(plan,jobs),
    checks:{...checks,unexpected:'passed'},directory:'local path'};
  const data=publicReceipt(record,identity,now);
  assert.deepEqual(data.checks,checks);
  assert.equal(data.proof,testedProof(tree,plan,jobs));
  assert.equal(JSON.stringify(data).includes('local path'),false);
  const env={GITHUB_REF:'refs/heads/master',GITHUB_EVENT_NAME:'push',GITHUB_SHA:head,GITHUB_REPOSITORY:repository,MELO_APPLE_VERIFICATION:JSON.stringify(data)};
  const params={env,event:{before:base,after:head},head,tree,parents:[base],jobs,proof:testedProof(tree,plan,jobs),knownRange:true,now};
  assert.deepEqual(cloudTargets(params),{merge:false,mac:false,iphone:false});
  for(const patch of [{source:null},{base:head},{completed:now+1},{completed:now-86400001},{status:'pending'},{selection:'bad'},{platform:'linux'},{checks:{}}])
    assert.equal(publicReceipt({...record,...patch},identity,now),null);
  const calls=[];
  publish(data,(cmd,args,{input})=>{calls.push([cmd,args,input]);return JSON.stringify(data)+'\n';});
  assert.equal(calls.length,2);
  assert.equal(calls[0][2],JSON.stringify(data));
  assert.equal(calls[0][1].at(-1),'github.com/'+repository);
  assert.equal(calls[1][0],'gh');
  assert.throws(()=>publish(data,()=>''),/readback/);
  let attempts=0;
  assert.throws(()=>publish(data,()=>{attempts++;throw Error('offline');}),/offline/);
  assert.equal(attempts,1,'never automatically resend a write with unknown status');
  assert.deepEqual(appleChecks({swift:true,nativeShell:false,suites:true}),{mac:['swift','iosBuild'],iphone:[]});
  assert.deepEqual(appleChecks({swift:true,nativeShell:true,suites:false}),{mac:['nativeShell','iosBuild'],iphone:[]});
});

test('the real hook blocks a pending result, without invoking the publisher',async t=>{
  const {execFileSync,spawnSync}=await import('node:child_process');
  const {fileURLToPath}=await import('node:url');
  const {mkdtemp,writeFile,mkdir,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {reviewSnapshot}=await import('./review-evidence.mjs');
  const root=await mkdtemp(join(tmpdir(),'melo-hook-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',stdio:'pipe'}).trim();
  git('init');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
  git('config','melo.appleReceipts','true');
  git('commit','--allow-empty','-m','base');
  const old=git('rev-parse','HEAD');
  await writeFile(join(root,'example.js'),'test');
  git('add','example.js');git('commit','-m','candidate');
  const next=git('rev-parse','HEAD'),digest=await reviewSnapshot({root,ref:next});
  const hook=fileURLToPath(new URL('./ci-apple-pre-push.mjs',import.meta.url));
  const run=()=>spawnSync(process.execPath,[hook,'origin',origin],{cwd:root,encoding:'utf8',
    input:'HEAD '+next+' refs/heads/master '+old+'\n'});
  assert.equal(run().status,0,'unrelated pushes remain eligible for full CI');
  const dir=join(root,'.git','melo-apple');
  await mkdir(dir);
  await writeFile(join(dir,old+'-'+digest+'.json'),JSON.stringify({status:'pending'}));
  const result=run();
  assert.equal(result.status,1);
  assert.match(result.stderr,/Push stopped/);
});
