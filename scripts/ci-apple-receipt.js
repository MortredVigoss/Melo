// Opt-in on a developer Mac. Keep verification local until an actual master push.
import {execFileSync} from 'node:child_process';
import {readFile,writeFile,rename,stat,mkdtemp,rm} from 'node:fs/promises';
import {resolve,join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {reviewSnapshot} from './review-evidence.mjs';
import {meloOrigin} from './ci-apple-pre-push.mjs';
import {parseTapSummary} from './test-tap-summary.js';
import {poolFileTimes} from './test-pool.js';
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

async function save(file,value) {
  const next=file+'.'+process.pid;
  await writeFile(next,JSON.stringify(value),{flag:'wx',mode:0o600});
  await rename(next,file);
}

export async function beginApple({root,plan,files,excluded,evidence,started}) {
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
  await save(path,{status:'pending',started});
  return {path,started,source,base,cloud,jobs,required};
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

export async function finishApple(context,{root,runner,summary}) {
  const {path,source,base,cloud,jobs,required,started}=context;
  if(!validIntegration(summary,source,base))throw Error('集成缺项、复测或源码不一致，不能声明通过');
  const checks={};
  const run=(label,cmd,args)=>runner.run(label,cmd,args);
  const mark=names=>{for(const name of names)checks[name]='passed';};
  const derived=await mkdtemp(join(tmpdir(),'melo-apple-'));
  try {
    if(required.mac.includes('iosBuild')||required.iphone.length) {
      await run('Apple · iOS 无签名构建','xcodebuild',['-project','ios/Melo.xcodeproj','-scheme','Melo',
        '-configuration','Debug','-sdk','iphonesimulator','-destination','generic/platform=iOS Simulator',
        '-derivedDataPath',join(derived,'app'),'CODE_SIGNING_ALLOWED=NO','build']);
      mark(['iosBuild']);
    }
    if(required.mac.length) {
      await assessMac({root,runner,summary,cloud,jobs,started,run});
      mark(required.mac);
    }
    if(required.iphone.length) {
      const dirs=[];
      for(const name of required.iphone.filter(key=>key!=='iosBuild')) {
        const result=await run('Apple · '+name,'env',['MELO_UI_DERIVED_DATA='+join(derived,'ui'),
          'python3','ios/scripts/test-connection-save-ui.py','--only',name]);
        const dir=(await read(result.log)).split('\n',1)[0];
        if(dirname(dir)!==join(root,'.tmp/key-save-ui-results'))throw Error('未找到本次 iPhone 回执');
        dirs.push(dir);
      }
      await run('Apple · 两条 UI 回执','python3',['ios/scripts/check-ui-receipts.py',...dirs]);
      mark(required.iphone);
    }
    if((await reviewSnapshot({root}))!==source||JSON.parse(await read(path)).started!==started)
      throw Error('验证期间源码或本次记录发生变化');
    const record={version:1,base,source,selection:selectionDigest(cloud,jobs),checks,platform:'darwin',
      status:'passed',started,completed:Date.now()};
    await save(join(runner.directory,'apple.json'),record);
    await save(path,record);
    console.log('Apple 验证完成，推送时自动核对并同步 '+Object.keys(checks).length+' 项，含补验共 '+Math.round((record.completed-started)/1000)+' 秒');
  } finally {await rm(derived,{recursive:true,force:true});}
}
