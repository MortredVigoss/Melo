import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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

export function ciChangedPaths(root, eventName, event, fallback=['package.json']) {
  const git = args => execFileSync('git', args, {cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe']});
  // Manual/initial/missing history must run all checks, never a guessed range.
  if(!['push','pull_request'].includes(eventName))return fallback;
  const base = eventName==='pull_request' ? event.pull_request?.base?.sha : event.before;
  if(!/^[a-f0-9]{40}$/i.test(base||'')||/^0+$/.test(base))return fallback;
  try {
    const start=eventName==='pull_request' ? git(['merge-base',base,'HEAD']).trim() : base;
    return git(['diff','--no-renames','--name-only','-z',start,'HEAD','--']).split('\0').filter(Boolean);
  } catch { return fallback; }
}

// Native shell tests compile desktop-app/ sources, so only the macOS job runs them.
export const NATIVE_SHELL_TESTS=['scripts/native-shutdown.test.js','scripts/desktop-server-lifecycle.test.js'];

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

// The old Ubuntu safety and Android jobs ran whole groups even for a narrow
// change. Take their union before sharding, without changing the local selector.
const FILE_TOOLS='src/tools/builtins/phase2a.fileTools.test.js';
const ANDROID_REPORTS=['scripts/android-task-report.test.js','scripts/android-target.test.js','scripts/android-test-results.test.js'];
export function cloudSelection(plan, files, excluded={}) {
  const jobs=ciJobs(plan);
  const selected=new Set(plan.files);
  const requireGroup=(pattern,required=[])=>{
    const group=files.filter(file=>pattern.test(file));
    if(!group.length||Object.keys(excluded).some(file=>pattern.test(file))||required.some(file=>!files.includes(file)))
      throw Error(`Incomplete CI regression group: ${pattern}`);
    for(const file of [...group,...required])selected.add(file);
  };
  if(jobs.safety)requireGroup(/^src\/safety\/[^/]+\.test\.js$/, [FILE_TOOLS]);
  if(jobs.android) {
    requireGroup(/^shared\/agent\/[^/]+\.test\.js$/, ANDROID_REPORTS);
    requireGroup(/^shared\/agent\/interpretation\/[^/]+\.test\.js$/);
  }
  const combined={...plan,files:[...selected].sort()};
  return {plan:combined,jobs:{...ciJobs(combined),nativeShell:combined.files.some(path=>NATIVE_SHELL_TESTS.includes(path)),suites:combined.swift}};
}

export function needsPhoneUI(paths) {
  return paths===null||paths.some(path=>!path.endsWith('.md')&&!path.startsWith('ios/Tests/')&&
    (path.startsWith('ios/')||path.startsWith('desktop-ui/opening/')||path==='.github/workflows/ios-ui.yml'));
}

export async function createCIPlan(root, eventName, event) {
  const range=ciChangedPaths(root,eventName,event,null);
  const changed=range??['package.json'];
  const {files,excluded}=await discoverRunnableTests(root);
  const provisional=planTests(changed,files);
  const impact=provisional.docs.length===changed.length ? null : await buildTestImpact(root);
  const plan=planTests(changed,files,impact);
  const selection=cloudSelection(plan,files,excluded);
  selection.jobs.iphone=needsPhoneUI(range);
  return {...selection,knownRange:range!==null};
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

// A pull request run uploads an artifact with this name: the exact files it
// checked out plus everything selected for them. Merging the same files selects
// the same checks, so master can tell that they already ran.
export function selectionDigest(plan, jobs) {
  const {changed,docs,reason,reasons,base,...selection}=plan;
  return createHash('sha256').update(JSON.stringify([selection,jobs])).digest('hex').slice(0,16);
}

export function testedProof(tree, plan, jobs) {
  return `tested-${tree}-${selectionDigest(plan,jobs)}`;
}

export const linuxJobNames=shards=>shards.map(shard=>`Linux Node, HTTP and browser (${shard})`);

// A maintainer can attest to a local run via repository configuration. Never
// read an exemption from the checkout, commit message, PR body or workflow input.
export function appleChecks(jobs) {
  return {
    mac:[
      ...(jobs.swift&&jobs.nativeShell!==false?['nativeShell']:[]),
      ...(jobs.swift&&jobs.suites!==false?['swift']:[]),
      ...(jobs.swift?['iosBuild']:[]),
      ...(jobs.safety?['macFileSafety']:[]),
      ...(jobs.swift&&jobs.replay?['taskReplay']:[]),
    ],
    iphone:jobs.iphone?['iosBuild','testSaveKeyThenReopenAndUseConnection','testAQuestionOutlivesARestartAndATappedAnswerGoesOn']:[],
  };
}

export function localAppleResults({env,event,head,tree,parents,jobs,proof,knownRange,now=Date.now()}) {
  const none={mac:false,iphone:false};
  if(!knownRange||!proof||env.GITHUB_EVENT_NAME!=='push'||env.GITHUB_REF!=='refs/heads/master'||parents.length!==1||
    env.GITHUB_SHA!==head||event.after!==head||!env.GITHUB_REPOSITORY||!event.before||
    ![head,tree,event.before].every(id=>/^[a-f0-9]{40}$/.test(id)&&!/^0+$/.test(id)))return none;
  let receipt;
  try { receipt=JSON.parse(env.MELO_APPLE_VERIFICATION); } catch { return none; }
  if(receipt?.version!==1||receipt.proof!==proof||receipt.repository!==env.GITHUB_REPOSITORY||receipt.base!==event.before||
    receipt.head!==head||receipt.tree!==tree||receipt.platform!=='darwin'||receipt.status!=='passed'||
    typeof receipt.verifiedAt!=='string')return none;
  const time=Date.parse(receipt.verifiedAt);
  if(!Number.isFinite(time)||time>now||now-time>24*60*60*1000)return none;
  const covers=checks=>checks.length>0&&checks.every(name=>receipt.checks?.[name]==='passed');
  const required=appleChecks(jobs);
  return {mac:covers(required.mac),iphone:covers(required.iphone)};
}

export function cloudTargets(context) {
  const {env,parents,jobs,knownRange}=context;
  const local=localAppleResults(context);
  return {
    merge:Boolean(knownRange)&&env.GITHUB_EVENT_NAME==='push'&&parents.length===2,
    mac:Boolean(jobs.swift||jobs.safety)&&!local.mac,
    iphone:Boolean(jobs.iphone)&&!local.iphone,
  };
}

// The first job of every pull request run uploads the proof.
const PROOF_JOB='Test impact plan', REUSE_POLL_MS=60_000, REUSE_WAIT_MS=50*60_000;
async function pullRequestState(read, run, proof, names) {
  const {jobs}=await read(`actions/runs/${run.id}/jobs?per_page=100`);
  const {artifacts}=await read(`actions/runs/${run.id}/artifacts?per_page=100&name=${proof}`);
  const ended=run.status==='completed';
  if(!artifacts.some(({name})=>name===proof)) {
    return ended||jobs.some(job=>job.name===PROOF_JOB&&job.status==='completed') ? 'different' : 'waiting';
  }
  const found=names.map(name=>jobs.find(job=>job.name===name));
  if(found.every(job=>job?.status==='completed'&&job.conclusion==='success'))return 'passed';
  return ended||found.some(job=>job?.status==='completed'&&job.conclusion!=='success') ? 'not passed' : 'waiting';
}

// Returns the pull request run whose named jobs all passed on exactly these
// files, waiting while that run is still going. Anything else returns null, and
// the caller then runs the checks itself.
export async function findTestedRun({read,head,workflow,proof,names,sleep,now=Date.now,wait=REUSE_WAIT_MS,log=console.log}) {
  if(!names.length||!/^[a-f0-9]{40}$/.test(head)||!/^tested-[a-f0-9]{40}(?:-[a-f0-9]{16})?$/.test(proof))return null;
  const deadline=now()+wait;
  for(;;) {
    const {workflow_runs:runs}=await read(`actions/runs?event=pull_request&head_sha=${head}&per_page=100`);
    let waiting=false;
    for(const run of runs.filter(({path})=>path===`.github/workflows/${workflow}`)) {
      const state=await pullRequestState(read,run,proof,names);
      log(`${run.html_url}: ${state}`);
      if(state==='passed')return run;
      waiting||=state==='waiting';
    }
    if(!waiting||now()+REUSE_POLL_MS>deadline)return null;
    await sleep(REUSE_POLL_MS);
  }
}

async function reuse(root, env, [workflow,proof,names]) {
  const read=async path=>{
    const response=await fetch(`${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/${path}`,{
      headers:{accept:'application/vnd.github+json',authorization:`Bearer ${env.GITHUB_TOKEN}`},signal:AbortSignal.timeout(30_000)});
    if(!response.ok)throw Error(`GitHub answered ${response.status} for ${path}`);
    return response.json();
  };
  let run=null;
  try {
    // Only a merge commit names the pull request version that was tested.
    const [head]=execFileSync('git',['show','-s','--format=%P','HEAD'],{cwd:root,encoding:'utf8'}).trim().split(' ').slice(1);
    if(head)run=await findTestedRun({read,head,workflow,proof,names:JSON.parse(names),sleep:ms=>new Promise(done=>setTimeout(done,ms))});
  } catch(error) {console.log(`::warning::Could not look up earlier checks, so they run again: ${error.message}`);}
  console.log(run?`::notice::These exact files already passed in ${run.html_url}`:'No finished green checks for these exact files; running them now');
  if(env.GITHUB_OUTPUT)await appendFile(env.GITHUB_OUTPUT,`tested=${Boolean(run)}\n`);
}

async function main() {
  const mode=process.argv[2]||'plan', extra=process.argv.slice(3);
  const allowed={plan:[0],linux:[0,1],swift:[0],shell:[0],reuse:[3]}[mode];
  if(!allowed?.includes(extra.length))throw Error('Usage: ci-test-plan.js [plan|linux [index/count]|swift|shell|reuse workflow proof jobs]');
  if(mode==='reuse')return reuse(process.cwd(),process.env,extra);
  const shard=parseShard(extra[0]);
  const root=process.cwd(), env={...process.env};
  const event=JSON.parse(await readFile(env.GITHUB_EVENT_PATH,'utf8'));
  const {plan,jobs,knownRange}=await createCIPlan(root,env.GITHUB_EVENT_NAME,event);
  await mkdir(resolve(root,'.tmp/ci'),{recursive:true});
  await writeFile(resolve(root,`.tmp/ci/plan-${mode}.json`),JSON.stringify({plan,jobs},null,2)+'\n');
  console.log(JSON.stringify({changed:plan.changed,jsFiles:plan.files.length,jobs,reasons:plan.reasons}));
  if(mode==='plan') {
    const {heavyCount}=await fileCosts(root,plan.files);
    const shards=linuxShards(heavyCount);
    const [head,tree,...parents]=execFileSync('git',['show','-s','--format=%H %T %P','HEAD'],{cwd:root,encoding:'utf8'}).trim().split(' ');
    const proof=testedProof(tree,plan,jobs);
    const targets=cloudTargets({env,event,head,tree,parents,jobs,knownRange,proof});
    const outputs={...jobs,...targets,linuxShards:JSON.stringify(shards),linuxJobs:JSON.stringify(linuxJobNames(shards)),proof};
    console.log(JSON.stringify({targets,requiredAppleChecks:appleChecks(jobs)}));
    if(env.GITHUB_OUTPUT)await appendFile(env.GITHUB_OUTPUT,Object.entries(outputs).map(([k,v])=>`${k}=${v}\n`).join(''));
    // Cheap documentation validation runs even if every product job is omitted.
    if(plan.docs.length)execFileSync(process.execPath,['scripts/check-doc-links.js',...plan.docs],{cwd:root,stdio:'inherit'});
    return;
  }
  const home=await mkdtemp(join(tmpdir(),'melo-ci-'));
  try {
    const runner=await createStageRunner({root,env:{...env,MELO_HOME:home,MELO_TEST_MODE:'1'}});
    const selected=mode==='linux'?await linuxShardPlan(root,plan,shard):plan;
    if(mode==='linux'&&shard.count>1)console.log(`Machine ${extra[0]}: ${selected.files.length} of ${plan.files.length} JS files`);
    const shellTests=plan.files.filter(path=>NATIVE_SHELL_TESTS.includes(path));
    const stages=mode==='shell'
      ? shellTests.length?[{label:'macOS native shell lifecycle',command:process.execPath,args:['--test','--test-reporter=tap',...shellTests]}]:[]
      : dailyStages({...selected,docs:[],android:false}).filter(stage=>(mode==='swift')===stage.label.startsWith('Swift '));
    for(const stage of stages) {
      const result=await runner.run(stage.label,stage.command,stage.args,{allowFailure:true});
      if(!result.code)continue;
      console.log(result.tail);
      for(const line of failureReport(await readFile(result.log,'utf8'),root))console.log(line);
      throw Error(`${stage.label} failed (${result.code})`);
    }
  } finally {await rm(home,{recursive:true,force:true});}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(error=>{console.error(error);process.exitCode=1;});
