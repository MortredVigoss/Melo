import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { contractCommand, observe as project } from './contractObserver.js';
import { reproducesSignal } from './signalProbe.js';
import { candidateFileOperation } from './candidateFiles.js';
import { generateRegressions, judgeRegressions, nextSeed, fingerprint } from './regression.js';
import { digest } from './runner.js';
import { developmentSignals } from './signals.js';
import { atomicJSON } from './store.js';

const check = (condition,message='Independent regression evidence changed') => {
  if (!condition) throw Error(message);
};
const sha = value => typeof value==='string' && /^[a-f0-9]{40}$/.test(value);
const hash = value => typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const format=1;
const summary=({total,failed,passed})=>({total,failed,passed});
const contractPolicy = r => ({caseId:r.caseId,seed:r.seed,evidenceHash:r.evidenceHash,verifier:r.verifier});
export const policyFor = job => digest(JSON.stringify({image:job.image,commands:job.commands,
  ...(job.regression && {issueId:job.issueId,regression:contractPolicy(job.regression)})}));

async function verifier() {
  return fingerprint([format, contractCommand, ...await Promise.all(['regression.js','contractGate.js','contractObserver.js','signalProbe.js']
    .map(async file=>digest(await readFile(new URL(file,import.meta.url)))) )]);
}

// This public sample travels with the patch. No holdout, source trace,
// repository path, model text or worker output enters the file.
function replayTest(r) {
  const row=generateRegressions(r.seed).find(c=>c.id===r.caseId);
  check(row);
  const path='shared/agent/regression-'+row.id+'-'+r.seed+'.test.js';
  const content=[
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { evaluate } from './index.js';",
    '',project.toString(),'',
    'test('+JSON.stringify(row.rule+' / '+row.id+' / seed '+r.seed)+', () => {',
    '  const input = '+JSON.stringify(row.input)+';',
    '  assert.deepStrictEqual(observe(evaluate, input), '+JSON.stringify(row.expected)+');',
    '});','',
  ].join('\n');
  return {path,content};
}
function bindTest(job) {
  const {path}=replayTest(job.regression);
  job.commands.unshift(['node','--test',path]);
}

// A report is addressed by content and lives outside every candidate checkout.
async function pin(folder, value) {
  const bytes=JSON.stringify(value);
  const id=digest(bytes);
  await mkdir(folder,{recursive:true,mode:0o700});
  const path=join(folder,id+'.json');
  try { await writeFile(path,bytes,{mode:0o600,flag:'wx'}); }
  catch(error) {
    if (error.code!=='EEXIST') throw error;
    check(await readFile(path,'utf8')===bytes);
  }
  return id;
}
async function pinned(folder,id) {
  check(hash(id));
  const data=await readFile(join(folder,id+'.json'),'utf8');
  check(digest(data)===id);
  return JSON.parse(data);
}

// Use tracked blobs, not the mutable worktree, its ignored files or its Git
// credentials. Only the portable core and its direct shared dependencies run.
async function stageModules(read, revision, workspace) {
  check(sha(revision),'Invalid contract revision');
  const listing=await read(['ls-tree','-rz',revision,'--','shared/agent','src/shared']);
  const rows=listing.split('\0').filter(Boolean).map(x=>x.match(/^100(?:644|755) blob ([a-f0-9]{40})\t((?:shared\/agent|src\/shared)\/[a-zA-Z0-9_./-]+\.js)$/))
    .filter(row=>row && !row[2].endsWith('.test.js') && !row[2].startsWith('shared/agent/dist/'));
  check(rows.length<=512 && rows.some(r=>r[2]==='shared/agent/index.js'),'Choose a committed Melo repository with a shared Agent core');
  let size=0;
  await writeFile(join(workspace,'package.json'),'{"type":"module"}');
  for (const [,blob,path] of rows) {
    check(!path.split('/').some(s=>s==='.' || s==='..' || !s),'Invalid module path');
    const text=await read(['cat-file','blob',blob]);
    size+=Buffer.byteLength(text);
    check(size<=16*1024*1024,'Core exceeds the isolated verification limit');
    await mkdir(dirname(join(workspace,path)),{recursive:true});
    await writeFile(join(workspace,path),text,{flag:'wx'});
  }
}

// The CLI transports data, not an acceptance boolean. Never treat a crash,
// missing line, garbled report or cleanup failure as a reproduced defect.
export function regressionController({home,env,store,git,runnerFactory}) {
  const root=join(store.root,'contracts');
  const reports=join(root,'reports');
  const signals=developmentSignals(home);
  const bindings=job=>join(store.directory(job.id),'regressions');
  let scanning;
  // Only stop a worker identified by its own durable receipt after its
  // controller has exited or relinquished ownership. Never restart the run.
  async function recover() {
    const entries=await readdir(root,{withFileTypes:true}).catch(error=>{
      if (error.code==='ENOENT') return [];
      throw error;
    });
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^observe-[a-z0-9]{6}$/i.test(entry.name)) continue;
      const directory=join(root,entry.name);
      const owner=await readFile(join(directory,'owner.json'),'utf8').then(JSON.parse).catch(error=>{
        if (error.code!=='ENOENT') throw error;
      });
      if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid<1) continue;
      if (!owner.released) {
        try { process.kill(owner.pid,0); continue; }
        catch (error) { if (error.code!=='ESRCH') continue; }
      }
      const runs=join(directory,'runs');
      for (const file of await readdir(runs).catch(error=>{if (error.code==='ENOENT') return []; throw error;})) {
        if (!/^[a-f0-9-]{36}\.json$/.test(file)) continue;
        const receipt=JSON.parse(await readFile(join(runs,file),'utf8'));
        check(receipt.id+'.json'===file && receipt.name==='melo-dev-'+receipt.id,'Unknown contract worker');
        if (['starting','running','cleanup_failed'].includes(receipt.status) || receipt.cleanupWarning)
          await runnerFactory({env,directory}).stop(receipt.name);
      }
      await rm(directory,{recursive:true,force:true});
    }
  }
  async function observe({read,revision,image,seed,signal,authorize,onStart}) {
    const cases=generateRegressions(seed);
    const input=cases.map(c=>c.input);
    await mkdir(root,{recursive:true,mode:0o700});
    const directory=await mkdtemp(join(root,'observe-'));
    const workspace=join(directory,'source');
    const runner=runnerFactory({env,directory});
    let cleanup=true;
    try {
      await atomicJSON(join(directory,'owner.json'),{pid:process.pid});
      await mkdir(workspace,{mode:0o700});
      await stageModules(read,revision,workspace);
      await authorize?.();
      signal?.throwIfAborted();
      const receipt=await runner.run({image,workspace,argv:contractCommand,input,signal,
        writable:true,collectChanges:false,timeoutMs:30000,onStart:async row=>{
          await onStart?.(row);
          await authorize?.();
          signal?.throwIfAborted();
        }});
      cleanup=receipt.status!=='cleanup_failed' && !receipt.cleanupWarning;
      signal?.throwIfAborted();
      check(cleanup && receipt.status==='passed' && receipt.exitCode===0 && !receipt.error,
        'Isolated contract worker did not finish. Check the image and core dependencies.');
      const log=await readFile(join(directory,'runs',receipt.id+'.log'),'utf8');
      check(Buffer.byteLength(log)<512*1024 && receipt.logHash===digest(log));
      let observed;
      try { observed=JSON.parse(log); } catch { throw Error('Invalid contract observations'); }
      const result=judgeRegressions(cases,observed);
      check(!observed.some(entry=>entry?.invalid),'Incomplete independent observations');
      return {seed,result,cases,observed,output:fingerprint(observed)};
    } finally {
      if (cleanup) await rm(directory,{recursive:true,force:true});
      else await atomicJSON(join(directory,'owner.json'),{pid:process.pid,released:true});
    }
  }

  async function scan({action,repository,image,issueId,seed}, signal) {
    check(['scan','replay'].includes(action) && typeof repository==='string' && repository.trim() &&
      typeof image==='string' && image.trim(),'Choose a repository and existing local image');
    const source=await git.repository(repository);
    const runner=runnerFactory({env,directory:root});
    const pinnedImage=await runner.image(image);
    const read=args=>git.invoke(args,source.root,{},{raw:true});
    const version=source.baseSha;
    const tree=await git.invoke(['rev-parse',version+'^{tree}'],source.root);
    const lock=await git.invoke(['ls-tree',version,'--','package-lock.json'],source.root);
    if (lock) {
      const labels=await runner.labels(pinnedImage);
      check(labels['melo.lock-sha256']===digest(await read(['show',version+':package-lock.json'])),
        'Select an image built from the current lockfile');
    }
    if (action==='replay') {
      const issue=await signals.proposal(issueId);
      check(issue.kind==='contract_failure' && issue.contract,'Select a recorded contract failure');
      const original=await pinned(reports,issue.contract.evidenceHash);
      check(original.version===issue.version && original.sample.id===issue.contract.caseId &&
        original.seed===issue.contract.seed && original.verifier===await verifier(),'The recorded test cannot be reproduced with this verifier');
      seed=original.seed;
    }
    if (seed===undefined) seed=nextSeed();
    const validator=await verifier();
    const {result,cases,observed,output}=await observe({read,revision:version,image:pinnedImage,seed,signal});
    const current=await git.repository(source.root);
    signal.throwIfAborted();
    check(current.baseSha===version && current.branch===source.branch && validator===await verifier(),'Baseline or verifier changed during the scan');
    const failures=[];
    for (const failure of result.failures) {
      const i=cases.findIndex(c=>c.id===failure.id);
      const evidenceHash=await pin(reports,{format,version,tree,seed,verifier:validator,
        sample:cases[i],observation:fingerprint(observed[i])});
      const issue=await signals.registerContract({kind:'contract_failure',caseId:failure.id,seed,version,evidenceHash});
      failures.push({...failure,issueId:issue.id});
    }
    const report={version,seed,...summary(result),failures};
    const reportId=await pin(reports,{...report,format,tree,image:pinnedImage,output,verifier:validator});
    return {...report,reportId};
  }

  async function prepare(job,issue) {
    if (issue.probe && !issue.contract) {
      const {group,seed}=issue.probe;
      check(generateRegressions(seed).some(row=>row.id.split('.')[0]===group));
      job.regression={caseId:group,seed,group,verifier:await verifier(),status:'planned'};
      return;
    }
    const c=issue.contract;
    const proof=await pinned(reports,c.evidenceHash);
    check(!job.iteration && job.baseSha===issue.version && proof.version===job.baseSha &&
      proof.seed===c.seed && proof.sample.id===c.caseId && proof.verifier===await verifier() &&
      proof.tree===await git.privateGit(job,['rev-parse',job.baseSha+'^{tree}']) &&
      fingerprint(proof.sample)===fingerprint(generateRegressions(c.seed).find(row=>row.id===c.caseId)),
      'Contract repair requires the original source and verifier. Scan this revision again.');
    const regression={...c,verifier:proof.verifier,status:'planned'};
    // Give the developer a public example. Only this example is exported.
    regression.example={rule:proof.sample.rule,input:proof.sample.input};
    job.regression=regression;
    bindTest(job);
  }

  async function attachTest(job) {
    const {path,content}=replayTest(job.regression);
    const current=await candidateFileOperation(job.workspace,'read',{path}).catch(error=>{
      if (error.code!=='ENOENT') throw error;
    });
    if (current) check(current.hash===digest(content),'The generated regression test was changed');
    else await candidateFileOperation(job.workspace,'write',{path,content,expectedHash:'missing'});
  }

  async function run(job,phase,{signal,authorize,save}) {
    const r=job.regression;
    if (!r) return;
    const baseline=phase==='before';
    const read=args=>git.privateGit(job,args,{raw:true});
    const revision=baseline?job.baseSha:job.headSha;
    const tree=await git.privateGit(job,['rev-parse',revision+'^{tree}']);
    check(job.policyHash===policyFor(job) && r.verifier===await verifier());
    let proof=r.evidenceHash ? await pinned(reports,r.evidenceHash) : null;
    const onStart=async row=>{job.activeRun={id:row.id,name:row.name,argv:['node']};await save(job);};
    const sample=async seed=>observe({read,revision,image:job.image,seed,signal,authorize,onStart});
    const original=await sample(r.seed);
    if (r.group && baseline && !proof) {
      const i=original.cases.findIndex((row,n)=>reproducesSignal(r.group,row,original.observed[n]));
      if (i<0) {
        job.activeRun=null;
        r.status='unreproduced';
        r.before=summary(original.result);
        await save(job);
        throw Error('The selected trace did not reproduce in the isolated contract suite');
      }
      const sample=original.cases[i];
      proof={format,version:revision,tree,seed:r.seed,verifier:r.verifier,sample,observation:fingerprint(original.observed[i])};
      r.evidenceHash=await pin(reports,proof);
      r.caseId=sample.id;
      r.example={rule:sample.rule,input:sample.input};
      bindTest(job);
      job.policyHash=policyFor(job);
    }
    const index=original.cases.findIndex(c=>c.id===r.caseId);
    check(index>=0 && proof?.version===job.baseSha && proof.verifier===r.verifier &&
      fingerprint(original.cases[index])===fingerprint(proof.sample) &&
      fingerprint(r.example)===fingerprint({rule:proof.sample.rule,input:proof.sample.input}));
    job.activeRun=null;
    const results=[original];
    if (!baseline && original.result.passed) {
      let unseen=nextSeed();
      if (unseen===r.seed) unseen=(unseen+1)>>>0;
      results.push(await sample(unseen));
      job.activeRun=null;
    }
    const observed=results.map(x=>x.observed);
    const seeds=results.map(x=>x.seed);
    const counts={total:results.reduce((n,x)=>n+x.result.total,0),failed:results.reduce((n,x)=>n+x.result.failed,0),
      passed:results.every(x=>x.result.passed)};
    check(r.verifier===await verifier() && job.policyHash===policyFor(job));
    r[phase]=counts;
    const succeeded=baseline ? original.result.failures.some(v=>v.id===r.caseId) &&
      fingerprint(original.observed[index])===proof.observation : counts.passed && results.length===2;
    r.status=baseline?(succeeded?'reproduced':'unreproduced'):(succeeded?'passed':'failed');
    if (succeeded) {
      // Record only the expected, bounded, synthetic projections for a green
      // candidate. Never persist free-form output supplied by a failing worker.
      const receipt={format,phase,job:job.id,revision,tree,policy:job.policyHash,counts,
        seeds,output:fingerprint(observed),observation:fingerprint(original.observed[index])};
      r[phase+'Proof']=await pin(bindings(job),receipt);
    }
    await save(job);
    check(succeeded,baseline?'Baseline did not reproduce this finding':'Candidate failed independent contract checks');
  }

  async function verify(job) {
    const r=job.regression;
    if (!r) return;
    check(r.status==='passed' && r.verifier===await verifier() && job.policyHash===policyFor(job));
    const proof=await pinned(reports,r.evidenceHash);
    check(proof.verifier===r.verifier && proof.version===job.baseSha && proof.seed===r.seed && proof.sample.id===r.caseId);
    const {path,content}=replayTest(r);
    check(job.commands[0]?.[2]===path && content===await git.privateGit(job,['show',job.headSha+':'+path],{raw:true}));
    for (const phase of ['before','after']) {
      const evidence=await pinned(bindings(job),r[phase+'Proof']);
      const revision=phase==='before'?job.baseSha:job.headSha;
      check(evidence.format===format && evidence.phase===phase && evidence.job===job.id &&
        evidence.policy===job.policyHash && evidence.revision===revision &&
        evidence.tree===await git.privateGit(job,['rev-parse',revision+'^{tree}']) &&
        fingerprint(evidence.counts)===fingerprint(r[phase]) && evidence.seeds[0]===r.seed);
      if (phase==='before') {
        check(!r.before.passed && r.before.failed>0 && evidence.observation===proof.observation && evidence.tree===proof.tree);
      } else {
        const [first,second]=evidence.seeds;
        check(first!==second && evidence.seeds.length===2 && r.after.passed && !r.after.failed && evidence.tree===job.treeSha);
        const expected=evidence.seeds.map(seed=>generateRegressions(seed).map(row=>row.expected));
        check(evidence.output===fingerprint(expected) && r.after.total===expected.flat().length);
      }
    }
  }
  return {
    prepare,run,verify,attachTest,recover,
    async scan(input) {
      check(!scanning,'A contract check is already running');
      const controller=new AbortController();
      const pending=scan(input,controller.signal);
      scanning={controller,pending};
      try { return await pending; } finally { scanning=null; }
    },
    async shutdown() {
      scanning?.controller.abort();
      await Promise.allSettled(scanning?[scanning.pending]:[]);
    },
  };
}
