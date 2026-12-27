import { reviewCommit, reviewSnapshot } from './review-evidence.mjs';
import { createStageRunner } from './test-stage-runner.js';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir, loadavg, cpus } from 'node:os';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { discoverRunnableTests } from './test-discovery.js';
import { currentTestPlan, planTests, isDocOnly } from './test-plan.js';
import { buildTestImpact } from './test-impact.js';
import { platformStages, stageBatches, stagesWithoutBrowser } from './test-stages.js';
import { parseTapSummary, isolatedRerunFiles, describeFailures } from './test-tap-summary.js';
import { poolFileTimes } from './test-pool.js';
import { browserRequired, findTestBrowser, NO_TEST_BROWSER } from '../src/testSupport/testChrome.js';
import { acquireTestLock, waitForLoad } from './test-run-guards.js';

// Two tiers (2026-10-24): `--files` runs the quick tier (one change, its
// dependents and the real-server tests when a public boundary moved); `--base`,
// no arguments and `--all` run the integration tier (the shared-tree rules,
// public boundaries widen). `--full` forces the integration tier for `--files`,
// `--quick` the quick tier for a range. A quick result never certifies the
// shared tree: the summary says `integrationRequired`, and the integration tier
// runs once per batch, in the pull request's CI or here when there is none.
const env = {...process.env};
const root = process.cwd();
const args = process.argv.slice(2);
let base, taskFiles, all=false, preview=false, tierFlag, platformFlag;
for(let i=0;i<args.length;i++) {
  const arg=args[i];
  if(arg==='--plan')preview=true;
  else if(arg==='--all')all=true;
  else if(arg==='--platform') {
    if(platformFlag!==undefined||!['darwin','linux'].includes(args[i+1]||''))throw Error('--platform requires darwin or linux');
    platformFlag=args[++i];
  }
  else if(arg==='--full'||arg==='--quick') {
    if(tierFlag)throw Error('Use only one of --full or --quick');
    tierFlag=arg==='--full'?'integration':'quick';
  } else if(arg==='--base') {
    if(base!==undefined||!args[i+1]||args[i+1].startsWith('--'))throw Error('--base requires one Git ref');
    base=args[++i];
  } else if(arg==='--files') {
    if(taskFiles)throw Error('--files may only be specified once');
    taskFiles=[];
    while(args[i+1]&&!args[i+1].startsWith('--')) {
      const path=relative(root,resolve(root,args[++i]));
      if(!path||path==='..'||path.startsWith('../')||isAbsolute(path))throw Error('--files paths must be files inside the repository');
      taskFiles.push(path);
    }
    if(!taskFiles.length)throw Error('--files requires at least one path');
  } else throw Error(`Unknown option: ${arg}`);
}
if([base!==undefined,Boolean(taskFiles),all].filter(Boolean).length>1)throw Error('Use only one of --base, --files or --all');
if(all&&tierFlag==='quick')throw Error('--all is always the integration tier');
const tier=all?'integration':tierFlag||(taskFiles?'quick':'integration');
const options={tier,all};
// Stages a platform cannot execute (Swift needs Xcode, Android needs a JDK)
// are reported as not executed here, never counted as passed. A Linux
// container (the isolated development runner) selects this automatically.
const platform=platformFlag||env.MELO_TEST_PLATFORM||(process.platform==='darwin'?'darwin':'linux');
if(!['darwin','linux'].includes(platform))throw Error('MELO_TEST_PLATFORM must be darwin or linux');
// Capture the inputs before selection. A fresh snapshot after waiting for
// the shared runner also catches source changes while queued. Explicit
// file plans and previews cannot certify a whole candidate.
const evidence = !preview && tier==='integration' && !taskFiles
  ? {version:1, base:reviewCommit(root,base), all, before:await reviewSnapshot({root})} : null;
const {files,excluded}=await discoverRunnableTests();
let plan=taskFiles?{...planTests(taskFiles,files,null,options),base:'显式任务文件（不代表整个共享工作树）'}:currentTestPlan(root,files,base,null,options);
if(all)plan.base='显式完整日常检查';
plan.quickChecks=Boolean(taskFiles);
const code=plan.changed.filter(path=>!isDocOnly(path));
if(all||code.some(path=>!path.endsWith('.test.js'))||code.some(path=>!files.includes(path))) {
  let impact=null;
  try {impact=await buildTestImpact(root);} catch(error) {console.warn(`依赖分析不可用，保守扩大：${error.message}`);}
  plan={...planTests(plan.changed,files,impact,options),base:plan.base,quickChecks:plan.quickChecks};
}
const tierLabel=(plan.tier==='quick'?'快速档（只证明改动影响面）':'集成档（共享树规则）')+(plan.fullUnit?'，已扩大到全部':'');
console.log(`日常回归 · ${tierLabel}：${plan.files.length}/${files.length} 个 JS 测试文件；${plan.base}；${plan.reason}`);
for(const reason of plan.reasons||[])console.log(`  · ${reason}`);
console.log(`浏览器：${plan.browsers?'设置':'无'}；渲染：${plan.renderer?'是':'否'}；Swift：${plan.swift?(plan.swiftSuites===null?'全部':plan.swiftSuites.join(', ')):'无'}`);
if(plan.integrationRequired)console.log('  ⚠ 快速档结果不代表共享树；集成档每批只跑一次，走 PR 时由 CI 执行，不走 PR 才在本地运行 npm test -- --base <该批开始前的提交>');
const {stages:platformOnly,skipped:platformSkipped}=platformStages(plan,platform);
// The pool leaves browser tests out where there is no browser. They are listed
// with what this platform skipped, so a receipt with a gap never counts as complete.
const {stages,skipped:browserSkipped,files:browserNotRun}=findTestBrowser({env})||browserRequired(env)?{stages:platformOnly,skipped:[],files:[]}:stagesWithoutBrowser(platformOnly,plan.files);
const planned=stages.map(stage=>stage.label);
console.log('本平台选中 '+(planned.join('、')||'无执行阶段'));
if(platformSkipped.length)console.log(`  ⚠ 本平台（${platform}）不执行：${platformSkipped.join('、')}；在 PR 和汇报中列为未验，不阻挡合并，本次结果不是原生验收`);
const browserNote=browserSkipped.length?`⚠ 没跑（不算通过，也不算失败）：${browserSkipped.join('、')}。${NO_TEST_BROWSER}`:'';
if(browserNote)console.log('  '+browserNote);
platformSkipped.push(...browserSkipped);
if(preview) {
  console.log(JSON.stringify({...plan,excluded,platform,platformSkipped,planned},null,2));
} else {
  // Nested runs (the gate's own fixtures, CI) skip the machine guards.
  const nested=env.MELO_TEST_NESTED==='1'||env.CI==='true';
  const number=(value,fallback)=>Number.isFinite(Number(value))&&value!==undefined&&value!==''?Number(value):fallback;
  const lock=nested?{acquired:false,waitedMs:0,holder:null,release:()=>{}}:await acquireTestLock({waitMs:number(env.MELO_TEST_LOCK_WAIT_MS,10*60_000),label:`${tierLabel} ${root}`});
  if(lock.holder&&lock.waitedMs>0)console.log(`等待了 ${Math.round(lock.waitedMs/1000)} s：另一套测试正在运行（pid ${lock.holder.pid}${lock.holder.label?' · '+lock.holder.label:''}）${lock.acquired?'，已接手':'，等待超时后继续'}`);
  const load=nested?{waitedMs:0,samples:[loadavg()[0]],exceeded:false}:await waitForLoad({max:number(env.MELO_TEST_LOAD_MAX,cpus().length*1.5),waitMs:number(env.MELO_TEST_LOAD_WAIT_MS,5*60_000),emit:console.log});
  if (evidence && (evidence.before!==await reviewSnapshot({root}) || evidence.base!==reviewCommit(root,base))) {
    evidence.before=null;
  }
  const home=await mkdtemp(join(tmpdir(),'melo-daily-'));
  const started=Date.now();
  // The load before this run's own stages: the JS pool sizes itself from what the machine had to spare.
  const runner=await createStageRunner({root,env:{...env,MELO_HOME:home,MELO_TEST_MODE:'1',MELO_TEST_NESTED:'1',MELO_TEST_BASELINE_LOAD:String(load.samples.at(-1)??0)}});
  const summary={version:1,tier:plan.tier,base:plan.base,reason:plan.reason,reasons:plan.reasons||[],selected:plan.files.length,total:files.length,integrationRequired:Boolean(plan.integrationRequired),platform:{name:platform,skipped:platformSkipped},browserNotRun,
    planned,stages:[],notRun:[],js:null,flaky:null,lock:{waitedMs:lock.waitedMs,acquired:lock.acquired},load:{atStart:load.samples.at(-1),waitedMs:load.waitedMs,exceeded:load.exceeded},ok:false,elapsedSeconds:0,directory:runner.directory};
  let apple,ios,appleTools,dailyFinished,preparationMs=0;
  const abort=new AbortController();
  const interrupt=()=>abort.abort(new Error('本机验证已取消'));
  const updateSummary=async()=>{
    summary.notRun=planned.filter(label=>!summary.stages.some(stage=>stage.label===label));
    if(summary.notRun.length)console.error('前序停止，尚未执行 '+summary.notRun.join('、'));
    // Preserve the daily timing boundary. The Apple build blocks the main
    // branch; only the UI runs may overlap. End-to-end time is reported below.
    summary.elapsedSeconds=Number((((dailyFinished??Date.now())-started-preparationMs)/1000).toFixed(1));
    if (evidence) summary.evidence={...evidence,after:await reviewSnapshot({root}),finishedAt:Date.now()};
  };
  const writeSummary=async()=>{
    if(apple)summary.apple=appleTools.appleTiming(runner.records,{started,preparationMs,parallel:Boolean(ios),ok:summary.ok});
    await writeFile(join(runner.directory,'summary.json'),JSON.stringify(summary,null,2)+'\n');
  };
  const record=stage=>summary.stages.push({label:stage.label,code:stage.code,seconds:Number(stage.seconds.toFixed(2)),log:stage.log});
  const runStage=stage=>runner.run(stage.label,stage.command,stage.args,{
    allowFailure:true,signal:apple?abort.signal:undefined,
    activeUI:stage.label==='JS 回归'?ios?.activeDirectory:undefined,
  });
  try {
    if(!nested&&evidence?.base&&platform==='darwin'&&process.platform==='darwin'&&!platformFlag&&!env.MELO_TEST_PLATFORM) {
      appleTools=await import('./ci-apple-receipt.js');
      apple=await appleTools.beginApple({root,plan,files,excluded,evidence,started,lock,env});
      if(apple) {
        process.on('SIGINT',interrupt);
        process.on('SIGTERM',interrupt);
      }
    }
    for(const [path,entry] of Object.entries(excluded))console.log(`QUARANTINED ${path}: ${entry.reason} (expires ${entry.expires})`);
    // Neighbouring stages of one group run together (see test-stages.js). The
    // group is recorded whole before a failure in it stops the run.
    for(const batch of stageBatches(stages)) {
      abort.signal.throwIfAborted();
      ios?.check();
      if(apple&&!platformSkipped.length&&batch[0].label==='JS 回归'&&appleTools.canOverlapUI(apple,{lock,load,env})) {
        const before=Date.now();
        try {
          ios=await appleTools.startIOS(apple,{root,runner,signal:abort.signal});
        } finally {preparationMs=Date.now()-before;}
      }
      if(batch.length>1) {
        const batchResults=await Promise.allSettled(batch.map(runStage));
        const results=batchResults.filter(r=>r.status==='fulfilled').map(r=>r.value);
        for(const result of results)record(result);
        const exception=batchResults.find(r=>r.status==='rejected');
        if(exception)throw exception.reason;
        const failed=results.find(result=>result.code);
        if(failed) {console.log(failed.tail);throw Error(`${failed.label} failed (${failed.code})`);}
        continue;
      }
      const stage=batch[0];
      const result=await runStage(stage);
      record(result);
      if(stage.label!=='JS 回归') {
        if(result.code) {console.log(result.tail);throw Error(stage.label+' failed ('+result.code+')');}
        continue;
      }
      const log=await readFile(result.log,'utf8');
      const tap=parseTapSummary(log);
      summary.js={tests:tap.tests,pass:tap.pass,fail:tap.fail,cancelled:tap.cancelled,skipped:tap.skipped,failures:describeFailures(tap,root)};
      // Where the stage's time went, and the order of the next run (longest first).
      const times=poolFileTimes(log);
      if(times.length) {
        summary.slowest=times.slice(0,10).map(row=>({file:row.file,seconds:Number((row.ms/1000).toFixed(1))}));
        console.log(`  JS 最慢：${summary.slowest.slice(0,3).map(row=>`${row.file} ${row.seconds}s`).join('；')}`);
        const cache=join(root,'.tmp/test-runs/file-times.json');
        const known=await readFile(cache,'utf8').then(JSON.parse,()=>({}));
        for(const row of times)known[row.file]=row.ms;
        await writeFile(cache,JSON.stringify(known)+'\n').catch(()=>{});
      }
      if(!result.code)continue;
      await ios?.stop();
      abort.signal.throwIfAborted();
      // One isolated rerun, only when every failure is timeout class (load),
      // recorded as its own stage. A real failure stops here.
      const rerun=env.MELO_TEST_NO_RERUN==='1'?null:isolatedRerunFiles(tap,root);
      if(!rerun) {console.log(result.tail);throw Error(`${stage.label} failed (${result.code})`);}
      console.log(`⚠ ${rerun.length} 个测试文件只有超时类失败（负载 ${loadavg()[0].toFixed(1)}），串行隔离复测一次：${rerun.join(', ')}`);
      const again=await runStage({label:'JS 隔离复测',command:process.execPath,args:['--test','--test-concurrency=1','--test-timeout=120000',...rerun]});
      record(again);
      const retap=parseTapSummary(await readFile(again.log,'utf8'));
      summary.flaky={files:rerun,loadAtFailure:Number(loadavg()[0].toFixed(2)),passed:!again.code,failures:describeFailures(retap,root)};
      if(again.code) {console.log(again.tail);throw Error(`JS 隔离复测 failed (${again.code})：超时类失败在空载下仍复现`);}
      console.log(`⚠ 隔离复测通过；首轮失败记为负载超时（见 summary.json flaky），不代表这些测试没有真实问题时也会通过`);
    }
    dailyFinished=Date.now();
    await updateSummary();
    summary.ok=true;
    if(apple) {
      abort.signal.throwIfAborted();
      await appleTools.finishApple(apple,{root,runner,summary,ios,signal:abort.signal,writeSummary});
    } else await writeSummary();
    console.log(`日常选定范围通过 (${summary.elapsedSeconds}s)。${platformSkipped.length?`本平台未执行：${platformSkipped.join("、")}。`:""}${plan.tier==='quick'?'快速档只证明显式任务范围；集成档每批只跑一次，走 PR 时由 CI 执行，不走 PR 才在本地运行 npm test -- --base <ref>。':taskFiles?'仅证明显式任务范围；共享树集成另验。':''}完整验证 npm run test:full 与发布验收 npm run release:verify 只在用户要求时运行。`);
    if(browserNote)console.log(browserNote);
    console.log(`摘要：${join(runner.directory,'summary.json')}`);
    if(apple)console.log(`本机含 Apple 补验 ${summary.apple.totalSeconds}s，UI 与日常测试重叠 ${summary.apple.overlapSeconds}s`);
  } catch(error) {
    summary.ok=false;
    dailyFinished??=Date.now();
    await ios?.stop();
    await updateSummary();
    await writeSummary();
    if(summary.js?.failures?.length)for(const line of summary.js.failures)console.error(`  ✗ ${line}`);
    console.error(error.message);
    console.error(`摘要：${join(runner.directory,'summary.json')}`);
    process.exitCode=1;
  } finally {
    await ios?.stop();
    process.off('SIGINT',interrupt);
    process.off('SIGTERM',interrupt);
    lock.release();await rm(home,{recursive:true,force:true});
  }
}
