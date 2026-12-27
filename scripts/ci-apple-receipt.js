// Opt-in on a developer Mac. Keep verification local until an actual master push.
import {execFileSync} from 'node:child_process';
import {openSync,closeSync,readFileSync,renameSync,unlinkSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {readFile,writeFile,stat,mkdtemp,rm,mkdir,lstat} from 'node:fs/promises';
import {resolve,join,dirname} from 'node:path';
import {cpus,tmpdir,totalmem} from 'node:os';
import {reviewSnapshot} from './review-evidence.mjs';
import {meloOrigin} from './ci-apple-pre-push.mjs';
import {parseTapSummary} from './test-tap-summary.js';
import {poolFileTimes,poolLimits} from './test-pool.js';
import {appleChecks,cloudSelection,selectionDigest,needsPhoneUI,NATIVE_SHELL_TESTS} from './ci-test-plan.js';

const read=path=>readFile(path,'utf8');
const git=(root,...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',stdio:'pipe'}).trim();

export function verifiedFiles(log) {
  const passed=new Set();
  const times=poolFileTimes(log);
  for(const part of log.split(/^# file /m).slice(1)) {
    const file=part.split('\n',1)[0];
    const tap=parseTapSummary(part.split(/^# file-time /m,1)[0]);
    const rows=times.filter(row=>row.file===file);
    const linuxOnly=file==='src/safety/commandSandbox.test.js'&&
      /^ok \d+ - a command cannot read the variables of Melo's own process # SKIP Linux only$/m.test(part);
    if(rows.length===1&&!rows[0].code&&tap.pass>0&&!tap.cancelled&&!tap.fail&&!tap.todo&&
       tap.tests===tap.pass+tap.skipped&&(!tap.skipped||(tap.skipped===1&&linuxOnly)))passed.add(file);
  }
  return passed;
}

export function swiftPassed(log,suites) {
  // swift-driver can print its version without a trailing newline.
  const ran=[...log.matchAll(/\b(\w+): (?:compiled|cached compile); running tests$/gm)].map(row=>row[1]);
  const count=Number(/^All (\d+) Swift suites passed;/m.exec(log)?.[1]);
  return count>0&&count===suites.length&&ran.length===count&&suites.every(name=>ran.includes(name));
}

export function validIntegration(summary,source,base) {
  const proof=summary.evidence;
  return Boolean(source&&base&&summary.ok===true&&summary.tier==='integration'&&
    summary.platform?.name==='darwin'&&summary.platform.skipped.length===0&&
    !summary.integrationRequired&&!summary.flaky&&!summary.browserNotRun.length&&!summary.notRun.length&&
    summary.planned.length&&summary.stages.length===summary.planned.length&&
    summary.stages.every((stage,i)=>stage.code===0&&stage.label===summary.planned[i])&&
    !summary.js?.fail&&!summary.js?.cancelled&&proof?.base===base&&proof.before===source&&proof.after===source);
}

// The runner lock can time out. Serialize just the final replacement, and
// compare the attempt ID under that lock, so an old worker cannot publish over
// a new pending run. No asynchronous work in the critical section.
async function save(file,value,guard) {
  const next=file+'.'+randomUUID(),mutex=file+'.writing';
  let fd;
  try {
    await writeFile(next,JSON.stringify(value),{flag:'wx',mode:0o600});
    fd=openSync(mutex,'wx',0o600);
    guard?.();
    renameSync(next,file);
  } finally {
    if(fd!==undefined){closeSync(fd);unlinkSync(mutex);}
    await rm(next,{force:true});
  }
}

export async function beginApple({root,plan,files,excluded,evidence,started,lock,env}) {
  if(!evidence?.base||!evidence.before||evidence.all||process.platform!=='darwin')return;
  const common=resolve(root,git(root,'rev-parse','--git-common-dir'));
  if(git(root,'config','--local','--get','--default','false','melo.appleReceipts')!=='true')return;
  if(!meloOrigin(git(root,'remote','get-url','--push','origin')))return;
  const {base,before:source}=evidence;
  const {quickChecks,...integration}=plan;
  const {plan:cloud,jobs}=cloudSelection(integration,files,excluded);
  jobs.iphone=needsPhoneUI(plan.changed);
  const required=appleChecks(jobs);
  if(!required.mac.length&&!required.iphone.length)return;
  const path=join(common,'melo-apple',base+'-'+source+'.json');
  // A new Apple attempt supersedes an old success even if interrupted.
  const attempt=randomUUID();
  await save(path,{status:'pending',started,attempt});
  return {path,started,source,base,cloud,jobs,required,attempt,
    incremental:lock?.acquired===true&&env?.MELO_APPLE_CLEAN!=='1',env};
}

async function assessMac({root,runner,summary,cloud,jobs,started,run}) {
  const logFor=label=>summary.stages.find(stage=>stage.label===label)?.log;
  if(jobs.suites) {
    const suites=cloud.swiftSuites??Object.keys(JSON.parse(execFileSync('python3',['ios/scripts/test.py','--list-suites'],{cwd:root,encoding:'utf8'})));
    if(!swiftPassed(await read(logFor('Swift 回归')),suites))throw Error('Swift 套件未齐');
  }
  if(jobs.replay&&jobs.swift) {
    const path=join(root,'.tmp/agent-task-eval-jscore.json');
    const report=JSON.parse(await read(path));
    if(report.host!=='JavaScriptCore'||(await stat(path)).mtimeMs<started)throw Error('未找到本次 JavaScriptCore 报告');
    await run('Apple · 任务回放',process.execPath,['scripts/eval-agent-tasks.js','--compare',path,'--out',join(runner.directory,'apple-node.json')]);
  }
  const required=cloud.files.filter(file=>NATIVE_SHELL_TESTS.includes(file)||
    (jobs.safety&&(/^src\/safety\/[^/]+\.test\.js$/.test(file)||file==='src/tools/builtins/phase2a.fileTools.test.js')));
  if(!required.length)return;
  const log=logFor('JS 回归')?await read(logFor('JS 回归')):'';
  const passed=verifiedFiles(log);
  const ran=new Set(poolFileTimes(log).map(row=>row.file));
  if(required.some(file=>ran.has(file)&&!passed.has(file)))throw Error('Mac 文件存在未通过或跳过的检查');
  const missing=required.filter(file=>!ran.has(file));
  if(missing.length) {
    const extra=await run('Apple · 仅补未选中的文件',process.execPath,['scripts/run-focused-tests.js',...missing]);
    const extraPassed=verifiedFiles(await read(extra.log));
    if(missing.some(file=>!extraPassed.has(file)))throw Error('Mac 补验未齐');
  }
}

// Only use spare capacity. Keep the JS pool's own limits, the original
// per-test timeouts and the order of Swift tests relative to compilers.
export function canOverlapUI({required},{lock,load,env,cores=cpus().length,bytes=totalmem()}) {
  if(!required.iphone.length||!lock.acquired||load.exceeded||env.MELO_APPLE_SERIAL==='1')return false;
  const busy=load.samples.at(-1);
  if(!Number.isFinite(busy)||bytes<16*1024**3)return false;
  const {slots}=poolLimits({env:{...env,MELO_TEST_BASELINE_LOAD:String(busy)},cores,load:busy});
  return cores-Math.floor(busy)-slots>=2;
}

export function appleTiming(records,{started,preparationMs,parallel,ok,now=Date.now()}) {
  // Both lanes are internally sequential. Intersect actual execution intervals,
  // never add overlapping durations or include setup in the overlap.
  const daily=records.filter(r=>['JS 回归','设置浏览器验收'].includes(r.label));
  const ui=records.filter(r=>r.label.startsWith('Apple · test'));
  let overlap=0;
  for(const a of daily)for(const b of ui)
    overlap+=Math.max(0,Math.min(a.finished,b.finished)-Math.max(a.started,b.started));
  return {ok,parallel,preparationSeconds:preparationMs/1000,overlapSeconds:overlap/1000,totalSeconds:(now-started)/1000};
}

// Only the machine-lock owner may use this checkout's Xcode intermediates.
// Unknown inputs and unstaged app changes always get a private cold build.
export async function buildDirectory(root,env,toolchain) {
  const inputs=['ios/Melo','ios/Melo.xcodeproj','ios/UITests','desktop-ui/opening'];
  if(git(root,'diff','--name-only','--',...inputs)||git(root,'ls-files','--others','--exclude-standard','--',...inputs))return;
  const sources=git(root,'ls-files','--stage','--',...inputs);
  if(!sources)return;
  const identity=toolchain??[
    execFileSync('xcodebuild',['-version'],{cwd:root,env,encoding:'utf8'}),
    execFileSync('xcrun',['--sdk','iphonesimulator','--show-sdk-version'],{cwd:root,env,encoding:'utf8'}),
    env.DEVELOPER_DIR,env.MELO_UI_IOS_VERSION,process.arch,
  ];
  const key=createHash('sha256').update(JSON.stringify([root,sources,identity])).digest('hex');
  const home=join(root,'.tmp','apple-xcode-v1');
  await mkdir(home,{recursive:true,mode:0o700});
  if(!(await lstat(home)).isDirectory())return;
  const marker=join(home,'inputs');
  const previous=await read(marker).then(JSON.parse,error=>{if(error.code!=='ENOENT')throw error;});
  if(previous!==key) {
    if(previous!==undefined&&(typeof previous!=='string'||!/^[a-f0-9]{64}$/.test(previous)))return;
    if(previous)await rm(join(home,previous),{recursive:true,force:true});
    await save(marker,key);
  }
  const folder=join(home,key);
  await mkdir(folder,{recursive:true,mode:0o700});
  if((await lstat(folder)).isDirectory())return folder;
}

// Xcode always builds, even on a cache hit. The readiness marker, devices,
// credentials, test results and the JS pool's activity signal are run-local.
export async function startIOS({required,incremental,env},{root,runner,signal}) {
  const derived=await mkdtemp(join(tmpdir(),'melo-apple-'));
  const cancel=new AbortController();
  const active=signal?AbortSignal.any([signal,cancel.signal]):cancel.signal;
  let uiArgs;
  const cleanup=()=>rm(derived,{recursive:true,force:true});
  const run=(label,cmd,args)=>{
    active.throwIfAborted();
    return runner.run('Apple · '+label,cmd,args,{signal:active,ownsDevice:cmd==='env'});
  };
  try {
    const build=required.mac.includes('iosBuild')||required.iphone.length>0;
    const cached=build&&incremental?await buildDirectory(root,env).catch(()=>null):null;
    const products=cached||derived;
    uiArgs=['MELO_UI_DERIVED_DATA='+join(products,'ui'),
      'MELO_UI_BUILD_TICKET='+join(derived,'ui-ready'),'python3','ios/scripts/test-connection-save-ui.py'];
    if(build) {
      await run('iOS 无签名构建','xcodebuild',['-project','ios/Melo.xcodeproj','-scheme','Melo',
        '-configuration','Debug','-sdk','iphonesimulator','-destination','generic/platform=iOS Simulator',
        '-derivedDataPath',join(products,'app'),'CODE_SIGNING_ALLOWED=NO','build']);
    }
    if(required.iphone.length)await run('编译 UI 测试','env',[...uiArgs,'--prepare']);
    signal?.throwIfAborted();
  } catch(error) {await cleanup();throw error;}
  let stopped=false,failure;
  async function execute() {
    if(!required.iphone.length)return;
    const dirs=[];
    for(const name of required.iphone.filter(key=>key!=='iosBuild')) {
      if(stopped)return;
      const result=await run(name,'env',[...uiArgs,'--prepared','--only',name]);
      await rm(join(derived,'booted'),{force:true});
      const dir=(await read(result.log)).split('\n',1)[0];
      if(dirname(dir)!==join(root,'.tmp/key-save-ui-results'))throw Error('未找到本次 iPhone 回执');
      dirs.push(dir);
    }
    if(!stopped)await run('两条 UI 回执','python3',['ios/scripts/check-ui-receipts.py',...dirs]);
  }
  // Observe rejection immediately, even while the main runner is busy. Never
  // kill the Python owner of a device before its shutdown/delete finally runs.
  const done=execute().finally(cleanup).catch(error=>{failure=error;});
  const check=()=>{
    signal?.throwIfAborted();
    if(failure)throw failure;
    if(stopped)throw Error('Apple 验证已中止');
  };
  return {
    check,activeDirectory:derived,
    async join(){await done;check();},
    async stop(){stopped=true;cancel.abort();await done;},
  };
}

export async function finishApple(context,{root,runner,summary,ios,signal,writeSummary}) {
  const {path,source,base,cloud,jobs,required,started,attempt}=context;
  if(!validIntegration(summary,source,base))throw Error('集成缺项、复测或源码不一致，不能声明通过');
  const device=ios??await startIOS(context,{root,runner,signal});
  await device.join();
  const run=(label,cmd,args)=>{
    signal?.throwIfAborted();
    return runner.run(label,cmd,args,{signal});
  };
  if(required.mac.length)await assessMac({root,runner,summary,cloud,jobs,started,run});
  const checks=Object.fromEntries([...required.mac,...required.iphone].map(key=>[key,'passed']));
  if((await reviewSnapshot({root}))!==source)throw Error('验证期间源码或本次记录发生变化');
  const checkOwner=()=>{
    device.check();
    const current=JSON.parse(readFileSync(path,'utf8'));
    if(!attempt||current.status!=='pending'||current.attempt!==attempt||current.started!==started)
      throw Error('本次记录已被新验证取代');
  };
  checkOwner();
  const record={version:1,base,source,selection:selectionDigest(cloud,jobs),checks,platform:'darwin',
    status:'passed',started,completed:Date.now()};
  await writeSummary();
  const local=join(runner.directory,'apple.json');
  await save(local,record,checkOwner);
  try {await save(path,record,checkOwner);}
  catch(error){await rm(local,{force:true});throw error;}
  console.log('Apple 验证完成，推送时自动核对并同步 '+Object.keys(checks).length+' 项，含补验共 '+Math.round((record.completed-started)/1000)+' 秒');
  return record;
}
