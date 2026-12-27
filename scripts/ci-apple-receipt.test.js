import test from 'node:test';
import assert from 'node:assert/strict';
import {verifiedFiles,swiftPassed,validIntegration,canOverlapUI,appleTiming,startIOS,finishApple,buildDirectory} from './ci-apple-receipt.js';
import {mkdtemp,writeFile,readFile,stat,rm,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {reviewSnapshot} from './review-evidence.mjs';
import {pushTarget,publicReceipt,publish} from './ci-apple-pre-push.mjs';
import {cloudSelection,appleChecks,cloudTargets,testedProof,selectionDigest} from './ci-test-plan.js';
import {planTests} from './test-plan.js';
import {discoverRunnableTests} from './test-discovery.js';

const base='a'.repeat(40),head='b'.repeat(40),tree='c'.repeat(40),source='d'.repeat(64);
const repository='MortredVigoss/Melo',origin=new URL(repository+'.git','https://github.com').href;
const update='HEAD '+head+' refs/heads/master '+base+'\n';

test('incremental Xcode artifacts are local to the checkout, matching inputs and toolchain',async t=>{
  const root=await mkdtemp(join(tmpdir(),'melo-xcode-cache-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const git=(...args)=>execFileSync('git',args,{cwd:root,stdio:'pipe'});
  git('init','-q');
  const inputs=['ios/Melo/App.swift','ios/UITests/Check.swift','ios/Melo.xcodeproj/project.pbxproj','desktop-ui/opening/page.js'];
  for(const file of inputs) {
    await mkdir(join(root,file,'..'),{recursive:true});
    await writeFile(join(root,file),'initial');
  }
  const commit=()=>{
    git('add','--',...inputs);
    git('-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','-m','inputs');
  };
  commit();
  const dir=()=>buildDirectory(root,{},['toolchain','26.4']);
  let current=await dir();
  assert.ok(current);
  await writeFile(join(current,'object'),'cached');
  await writeFile(join(root,'unrelated.js'),'new');
  assert.equal(await dir(),current);
  assert.equal(await readFile(join(current,'object'),'utf8'),'cached');
  for(const file of inputs) {
    await writeFile(join(root,file),'changed');
    assert.equal(await dir(),undefined,'dirty inputs use private output');
    commit();
    const next=await dir();
    assert.notEqual(next,current);
    await assert.rejects(stat(current),{code:'ENOENT'});
    current=next;
  }
  assert.notEqual(await buildDirectory(root,{},['another toolchain','26.4']),current);
});

test('overlap requires a selected device, real lock and capacity beyond the existing JS pool',()=>{
  const context={required:{iphone:['iosBuild','one','two']}};
  const options={lock:{acquired:true},load:{samples:[3.47],exceeded:false},env:{},cores:10,bytes:16*1024**3};
  assert.equal(canOverlapUI(context,options),true);
  for(const change of [{lock:{acquired:false}},{load:{samples:[1],exceeded:true}},{load:{samples:[]}},
    {load:{samples:[9]}},{cores:4},{bytes:8*1024**3},{env:{MELO_TEST_CONCURRENCY:'7'}},{env:{MELO_APPLE_SERIAL:'1'}}])
    assert.equal(canOverlapUI(context,{...options,...change}),false);
  assert.equal(canOverlapUI({required:{iphone:[]}},options),false);
});

test('timing counts only simultaneous UI and daily test intervals, excluding compiler time and gaps',()=>{
  const records=[
    ['Apple · 编译 UI 测试',0,1500],['Apple · testOne',1500,5500],['Apple · testTwo',6500,9100],
    ['JS 回归',2000,7000],['设置浏览器验收',8000,9200],
  ].map(([label,started,finished])=>({label,started,finished}));
  assert.deepEqual(appleTiming(records,{started:0,preparationMs:1500,parallel:true,ok:true,now:9500}),
    {ok:true,parallel:true,preparationSeconds:1.5,overlapSeconds:5.1,totalSeconds:9.5});
});

async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),'melo-ui-overlap-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const calls=[],first=Promise.withResolvers(),controller=new AbortController();
  const required={mac:['iosBuild'],iphone:['iosBuild','testOne','testTwo']};
  const context={source,base,started:11,required,path:join(root,'attempt.json'),cloud:{files:[]},jobs:{}};
  const summary={ok:true,tier:'integration',platform:{name:'darwin',skipped:[]},planned:['JS 回归'],
    stages:[{label:'JS 回归',code:0}],notRun:[],browserNotRun:[],evidence:{base,before:source,after:source}};
  await writeFile(context.path,JSON.stringify({status:'pending',started:11}));
  const runner={directory:root,async run(label,command,args){
    calls.push({label,command,args});
    if(label==='Apple · testOne')await first.promise;
    const log=join(root,calls.length+'.log');
    await writeFile(log,join(root,'.tmp/key-save-ui-results','run-'+calls.length)+'\n');
    return {log};
  }};
  return {context,params:{root,runner,summary,signal:controller.signal},controller,calls,first};
}

test('no second boot until the first finishes, no early publication and no receipt after source drift',async t=>{
  const {context,params,calls,first}=await fixture(t);
  const ios=await startIOS(context,params);
  assert.deepEqual(calls.map(c=>c.label),['Apple · iOS 无签名构建','Apple · 编译 UI 测试','Apple · testOne']);
  assert.ok(calls[1].args.includes('--prepare'));
  assert.ok(calls[1].args[1].startsWith('MELO_UI_BUILD_TICKET='));
  const dir=calls[0].args[calls[0].args.indexOf('-derivedDataPath')+1];
  const completion=finishApple(context,{...params,ios});
  assert.equal(JSON.parse(await readFile(context.path)).status,'pending');
  assert.equal(calls.length,3);
  first.resolve();
  await assert.rejects(completion,/源码或本次记录/);
  assert.deepEqual(calls.slice(3).map(c=>c.label),['Apple · testTwo','Apple · 两条 UI 回执']);
  assert.ok(calls.slice(2,4).every(c=>c.args.includes('--prepared')&&c.args[0]===calls[1].args[0]));
  assert.ok(calls.slice(2,4).every(c=>c.args[1]===calls[1].args[1]));
  assert.notEqual(calls[4].args.at(-1),calls[4].args.at(-2));
  await assert.rejects(stat(join(dir,'..')),{code:'ENOENT'});
  assert.equal(JSON.parse(await readFile(context.path)).status,'pending');
});

test('failure, cancellation or a stopped main lane prevent later launches and wait for device cleanup',async t=>{
  for(const mode of ['cancel','stop','ui']) {
    const {context,params,calls,first,controller}=await fixture(t);
    const ios=await startIOS(context,params);
    let drained=false;
    const cleanup=mode==='stop'?ios.stop().then(()=>{drained=true;}):null;
    if(mode==='cancel')controller.abort();
    assert.equal(drained,false);
    if(mode==='ui')first.reject(Error('test failed'));else first.resolve();
    if(cleanup)await cleanup;
    await assert.rejects(ios.join(),/aborted|中止|test failed/);
    await ios.stop();
    assert.equal(calls.length,3);
    assert.equal(JSON.parse(await readFile(context.path)).status,'pending');
    await assert.rejects(stat(join(calls[0].args[calls[0].args.indexOf('-derivedDataPath')+1],'..')),{code:'ENOENT'});
  }
});

test('only the current attempt publishes after the UI and durable summary, including on serial fallback',async t=>{
  for(const mode of ['overlap','serial','newer','cancel','summary error']) {
    const {context,params,calls,first,controller}=await fixture(t);
    const {root,summary}=params;
    execFileSync('git',['init','-q'],{cwd:root});
    // Keep generated results private to the temporary repository.
    await writeFile(join(root,'.git','info','exclude'),'*.log\nattempt.json\napple.json*\n');
    await writeFile(join(root,'source.js'),'verified');
    context.source=await reviewSnapshot({root});
    assert.ok(context.source);
    summary.evidence.before=summary.evidence.after=context.source;
    context.attempt='first';
    const pending={started:context.started,status:'pending',attempt:context.attempt};
    await writeFile(context.path,JSON.stringify(pending));
    const ios=mode==='serial'?null:await startIOS(context,params);
    let wrote=false;
    const writeSummary=async()=>{
      assert.equal(calls.at(-1).label,'Apple · 两条 UI 回执');
      assert.equal(JSON.parse(await readFile(context.path)).status,'pending');
      if(mode==='summary error')throw Error('disk full');
      if(mode==='newer')await writeFile(context.path,JSON.stringify({...pending,attempt:'second'}));
      if(mode==='cancel')controller.abort();
      wrote=true;
    };
    first.resolve();
    const operation=finishApple(context,{...params,ios,writeSummary});
    if(mode==='serial'||mode==='overlap') {
      const record=await operation;
      assert.ok(wrote);
      assert.equal(record.status,'passed');
      assert.deepEqual(JSON.parse(await readFile(context.path)),record);
      assert.deepEqual(JSON.parse(await readFile(join(root,'apple.json'))),record);
      assert.equal(calls.length,5);
    } else {
      await assert.rejects(operation,/新验证|aborted|disk full/);
      assert.equal(JSON.parse(await readFile(context.path)).status,'pending');
      await assert.rejects(stat(join(root,'apple.json')),{code:'ENOENT'});
    }
  }
});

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
  const {spawnSync}=await import('node:child_process');
  const {fileURLToPath}=await import('node:url');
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
