import { execFileSync } from 'node:child_process';
import { readFile, writeFile, appendFile, mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { planTests } from './test-plan.js';
import { buildTestImpact } from './test-impact.js';
import { discoverRunnableTests } from './test-discovery.js';
import { dailyStages } from './test-stages.js';
import { createStageRunner } from './test-stage-runner.js';
import { heavyTests } from './test-pool.js';
import { parseTapSummary, describeFailures } from './test-tap-summary.js';

export function ciChangedPaths(root, eventName, event) {
  const git = args => execFileSync('git', args, {cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe']});
  // Manual/initial/missing history must run all checks, never a guessed range.
  if(!['push','pull_request'].includes(eventName))return ['package.json'];
  const base = eventName==='pull_request' ? event.pull_request?.base?.sha : event.before;
  if(!/^[a-f0-9]{40}$/i.test(base||'')||/^0+$/.test(base))return ['package.json'];
  try {
    const start=eventName==='pull_request' ? git(['merge-base',base,'HEAD']).trim() : base;
    return git(['diff','--no-renames','--name-only','-z',start,'HEAD','--']).split('\0').filter(Boolean);
  } catch { return ['package.json']; }
}

// Native shell tests compile desktop-app/ sources, so only the macOS job runs them.
const NATIVE_SHELL_TESTS=['scripts/native-shutdown.test.js','scripts/desktop-server-lifecycle.test.js'];

export function ciJobs(plan) {
  return {
    linux: Boolean(plan.files.length||plan.syntax===null||plan.syntax.length||plan.browsers||plan.renderer),
    swift: Boolean(plan.swift||plan.files.some(path=>NATIVE_SHELL_TESTS.includes(path))),
    safety: Boolean(plan.fullUnit||plan.files.some(p=>p.startsWith('src/safety/')||p==='src/tools/builtins/phase2a.fileTools.test.js')),
    android: Boolean(plan.android||plan.fullUnit),
    full: Boolean(plan.fullUnit),
    replay: Boolean(plan.fullUnit||plan.swiftSuites?.includes('SharedAgentCoreTests')),
  };
}

export async function createCIPlan(root, eventName, event) {
  const changed=ciChangedPaths(root,eventName,event);
  const {files}=await discoverRunnableTests(root);
  const provisional=planTests(changed,files);
  const impact=provisional.docs.length===changed.length ? null : await buildTestImpact(root);
  const plan=planTests(changed,files,impact);
  return {plan,jobs:ciJobs(plan)};
}

// Hosted Linux runs one real browser or server at a time (MELO_TEST_HEAVY_MAX),
// so those files decide how long the job takes. A large selection is therefore
// split over three machines. A small one stays on one: every machine first
// spends about a minute on its environment.
const LINUX_SHARDS=3, SHARD_FROM_HEAVY=9;
export function linuxShards(heavyCount) {
  const count=heavyCount<SHARD_FROM_HEAVY?1:LINUX_SHARDS;
  return Array.from({length:count},(_,index)=>`${index+1}/${count}`);
}

export function parseShard(value='1/1') {
  const match=/^([1-9]\d*)\/([1-9]\d*)$/.exec(value);
  if(!match||Number(match[1])>Number(match[2]))throw Error('A shard is written as index/count, for example 1/3');
  return {index:Number(match[1])-1,count:Number(match[2])};
}

// Rough seconds on a hosted runner, used only to balance the machines: a wrong
// guess makes one machine slower and never drops a file.
const LIGHT_COST=0.4, SERVER_COST=4, BROWSER_COST=6, SETTINGS_JOURNEY_COST=40;
export async function fileCosts(root, files) {
  const heavy=await heavyTests(root,files);
  const costs=new Map(await Promise.all(files.map(async file=>{
    if(!heavy.has(file))return [file,LIGHT_COST];
    if(!file.endsWith('.browser.test.js'))return [file,SERVER_COST];
    return [file,BROWSER_COST+(await stat(resolve(root,file))).size/1000];
  })));
  return {costs,heavyCount:heavy.size};
}

// Most expensive first, each to the machine with the least work so far.
export function shardFiles(costs, count, reserved=0) {
  const shards=Array.from({length:count},(_,index)=>({cost:index?0:reserved,files:[]}));
  for(const [file,cost] of [...costs].sort((a,b)=>b[1]-a[1]||(a[0]<b[0]?-1:1))) {
    const shard=shards.reduce((least,next)=>next.cost<least.cost?next:least);
    shard.files.push(file);shard.cost+=cost;
  }
  return shards.map(shard=>shard.files.sort());
}

// The first machine also runs every stage that is not the JS regression.
export async function linuxShardPlan(root, plan, {index,count}) {
  const regression=plan.files.filter(path=>!plan.preflightTests.includes(path));
  const {costs}=await fileCosts(root,regression);
  const files=shardFiles(costs,count,plan.browsers?SETTINGS_JOURNEY_COST:0)[index];
  return index===0 ? {...plan,files:[...plan.preflightTests,...files]}
    : {...plan,files,preflightTests:[],syntax:[],renderer:false,browsers:false};
}

// The stage log ends with file times, so the job log used to end without the
// name of the test that failed. GitHub also shows ::error lines on the run page.
export function failureReport(log, root, limit=40) {
  const summary=parseTapSummary(log), lines=describeFailures(summary,root,limit);
  if(summary.failures.length>limit)lines.push(`… and ${summary.failures.length-limit} more`);
  return lines.map(line=>`::error::${line.replaceAll('%','%25').replaceAll('\r','%0D').replaceAll('\n','%0A')}`);
}

async function main() {
  const mode=process.argv[2]||'plan';
  if(!['plan','linux','swift'].includes(mode)||process.argv.length>(mode==='linux'?4:3))throw Error('Usage: ci-test-plan.js [plan|linux [index/count]|swift]');
  const shard=parseShard(process.argv[3]);
  const root=process.cwd(), env={...process.env};
  const event=JSON.parse(await readFile(env.GITHUB_EVENT_PATH,'utf8'));
  const {plan,jobs}=await createCIPlan(root,env.GITHUB_EVENT_NAME,event);
  await mkdir(resolve(root,'.tmp/ci'),{recursive:true});
  await writeFile(resolve(root,`.tmp/ci/plan-${mode}.json`),JSON.stringify({plan,jobs},null,2)+'\n');
  console.log(JSON.stringify({changed:plan.changed,jsFiles:plan.files.length,jobs,reasons:plan.reasons}));
  if(mode==='plan') {
    const {heavyCount}=await fileCosts(root,plan.files);
    const outputs={...jobs,linuxShards:JSON.stringify(linuxShards(heavyCount))};
    if(env.GITHUB_OUTPUT)await appendFile(env.GITHUB_OUTPUT,Object.entries(outputs).map(([k,v])=>`${k}=${v}\n`).join(''));
    // Cheap documentation validation runs even if every product job is omitted.
    if(plan.docs.length)execFileSync(process.execPath,['scripts/check-doc-links.js',...plan.docs],{cwd:root,stdio:'inherit'});
    return;
  }
  const home=await mkdtemp(join(tmpdir(),'melo-ci-'));
  try {
    const runner=await createStageRunner({root,env:{...env,MELO_HOME:home,MELO_TEST_MODE:'1'}});
    const selected=mode==='linux'?await linuxShardPlan(root,plan,shard):plan;
    if(mode==='linux'&&shard.count>1)console.log(`Machine ${process.argv[3]}: ${selected.files.length} of ${plan.files.length} JS files`);
    const stages=dailyStages({...selected,docs:[],android:false});
    for(const stage of stages) {
      const swift=stage.label.startsWith('Swift ');
      if((mode==='swift')!==swift)continue;
      const result=await runner.run(stage.label,stage.command,stage.args,{allowFailure:true});
      if(!result.code)continue;
      console.log(result.tail);
      for(const line of failureReport(await readFile(result.log,'utf8'),root))console.log(line);
      throw Error(`${stage.label} failed (${result.code})`);
    }
    const nativeShellTests=plan.files.filter(path=>NATIVE_SHELL_TESTS.includes(path));
    if(mode==='swift'&&nativeShellTests.length)await runner.run('macOS native shell lifecycle',process.execPath,['--test',...nativeShellTests]);
  } finally {await rm(home,{recursive:true,force:true});}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(error=>{console.error(error);process.exitCode=1;});
