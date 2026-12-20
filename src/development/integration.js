// The desktop service supplies a locked job and a verification callback. Chat,
// candidate tools and HTTP input supply neither approval nor a Git executable.
import { lstat, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { command } from './process.js';
import { createGit } from './git.js';
import { digest } from './runner.js';

const check = (condition, why) => { if (!condition) throw Error(why); };
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const printable = value => typeof value === 'string' && value.length > 0 && value.length <= 512 &&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
const gateCommand = job => ['npm','test','--','--base',job.baseSha];
const binding = job => digest(JSON.stringify([job.id, job.repository, job.branch, job.baseSha, job.headSha,
  job.treeSha, job.workspace, job.gitDir, job.policyHash, job.image]));
const requireCandidate = job => {
  check(job.status === 'awaiting_merge' && (!job.iteration || (job.promotion?.valid === true &&
    !job.promotion.retiredAt && !job.promotion.retired && job.promotion.headSha === job.headSha && !job.iteration.parentId && job.iteration.role === 'initial')),
  'Only a verified candidate or promoted iteration can be integrated');
  check(sha(job.baseSha) && sha(job.headSha) && sha(job.treeSha) && job.baseSha !== job.headSha &&
    printable(job.branch) && !job.branch.startsWith('-') && printable(job.repository) &&
    isAbsolute(job.repository) && isAbsolute(job.gitDir) && isAbsolute(job.workspace) &&
    /^dev_[a-f0-9-]{36}$/.test(job.id) && /^sha256:[a-f0-9]{64}$/.test(job.image), 'Invalid integration identity');
};

async function macApproval({operation,repository,branch,baseSha,headSha,remote}) {
  const action = operation === 'merge' ? '快进合并' : '推送';
  const details = ['Melo · '+action, repository, '分支  '+branch, '基线  '+baseSha, '候选  '+headSha,
    remote ? '推送到  '+remote : '仅在本机合并，未授权推送'].join('\n');
  // Both display values are ordinary argv items, never AppleScript source.
  const script = 'on run args\nset choice to item 2 of args\n' +
    'set reply to display dialog (item 1 of args) buttons {"取消", choice} default button "取消" cancel button "取消" with icon caution giving up after 120\n' +
    'if gave up of reply then return "timeout"\nreturn button returned of reply\nend run';
  const result = await command('/usr/bin/osascript',['-e',script,details,action],{timeoutMs:125000});
  return !result.stopped && result.code === 0 && result.stdout.trim() === action;
}

function sourceGit(cwd,env) {
  // Preserve the user's normal config, credential helpers, signing and hooks.
  // No inherited git-dir overrides, shell fragments, tokens or candidate PATH.
  const runEnv = Object.fromEntries(['HOME','PATH','TMPDIR','SSH_AUTH_SOCK','XDG_CONFIG_HOME','LANG']
    .filter(key=>env[key]).map(key=>[key,env[key]]));
  Object.assign(runEnv,{GIT_TERMINAL_PROMPT:'0',GIT_NO_REPLACE_OBJECTS:'1',GIT_ALLOW_PROTOCOL:'file:ssh:https'});
  return async args=>{
    const result=await command(process.platform === 'darwin' ? '/usr/bin/git':'git',
      ['--no-optional-locks','-c','core.fsmonitor=false',...args],{cwd,env:runEnv,timeoutMs:120000});
    // The transport and hooks may include private information in diagnostics.
    check(!result.stopped && result.code === 0, 'Integration Git step failed: '+args[0]);
    return result.stdout.replace(/\n$/,'');
  };
}

async function targetRemote(git) {
  const url=await git(['remote','get-url','--push','--all','origin']);
  check(printable(url) && !/[?#\\]/.test(url) && !url.startsWith('-'), 'Expected one safe origin push target');
  let label;
  if (isAbsolute(url)) {
    check(await realpath(url) === url && (await lstat(url)).isDirectory(), 'Invalid local Git destination');
    label = url;
  } else if (/^(?:git@)?[a-z0-9.-]+:[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(url)) {
    label = url.replace(/^git@/,'');
  } else {
    check(/^(?:https|ssh):\/\//.test(url),'Unsupported Git remote');
    const parsed=new URL(url);
    check(!parsed.password && (!parsed.username || (parsed.username==='git' && parsed.protocol==='ssh:')) &&
      parsed.host && !parsed.hostname.startsWith('-') && /^\/[a-zA-Z0-9_./-]+$/.test(parsed.pathname) && parsed.pathname !== '/',
    'Remove inline credentials or unsupported characters from origin');
    label=parsed.protocol+'//'+parsed.host+parsed.pathname;
  }
  check(await git(['ls-remote','--get-url',url])===url,'Git destination is rewritten');
  return {url,label,fingerprint:digest(url)};
}

async function verifyGate(job,gate) {
  check(gate?.binding === binding(job) && /^[a-f0-9-]{36}$/.test(gate.id), 'Missing isolated integration gate');
  const prefix=join(dirname(job.workspace),'runs',gate.id);
  const data=await readFile(prefix+'.json');
  const log=await readFile(prefix+'.log').catch(error=>{if(error.code==='ENOENT')return Buffer.alloc(0);throw error;});
  const receipt=JSON.parse(data);
  check(gate.receiptHash===digest(data) && receipt.id===gate.id && receipt.image===job.image &&
    receipt.logHash===digest(log) && receipt.status==='passed' && receipt.exitCode===0 &&
    JSON.stringify(receipt.argv)===JSON.stringify(gateCommand(job)),'Integration evidence changed or failed');
}

async function validate(job,privateGit,runner) {
  check(typeof runner?.run==='function','Isolated integration runner is required');
  const folder=await mkdtemp(join(dirname(job.workspace),'integration-'));
  try {
    const trial={baseSha:job.headSha,workspace:join(folder,'candidate'),gitDir:join(folder,'git')};
    await privateGit.checkout(trial,job.gitDir);
    check(await privateGit.tree(trial)===job.treeSha,'Integration checkout changed');
    const result=await runner.run({image:job.image, workspace:trial.workspace, gitDir:trial.gitDir,
      argv:gateCommand(job), collectChanges:false, writable:true, timeoutMs:3600000});
    check(result?.status==='passed' && result.exitCode===0 && /^[a-f0-9-]{36}$/.test(result.id),
      'Isolated integration checks failed');
    const file=join(dirname(job.workspace),'runs',result.id+'.json');
    const gate={binding:binding(job),id:result.id,receiptHash:digest(await readFile(file))};
    await verifyGate(job,gate);
    return gate;
  } finally { await rm(folder,{recursive:true,force:true}); }
}

export async function integrateCandidate(options) {
  try { return await integrate(options); }
  catch (error) {
    // Never surface transport errors, absolute paths or hook diagnostics.
    if (error.code || /[\/\n\r]|:\/\//.test(error.message))
      throw Error('Integration interrupted. Check the local job and destination before continuing.');
    throw error;
  }
}

async function integrate({job,operation,verify,save,env,runner,directory,confirm=macApproval}) {
  check(['merge','push'].includes(operation),'Unknown integration operation');
  check(confirm !== macApproval || (process.platform==='darwin' && env.MELO_TEST_MODE!=='1'),
    'Native desktop confirmation required');
  requireCandidate(job);
  const {branch,repository,baseSha,headSha,treeSha,workspace,gitDir}=job;
  const key=binding(job), push=operation==='push', ref='refs/heads/'+branch;
  const git=sourceGit(repository,env), privateGit=createGit(env);
  check(directory===dirname(workspace) && dirname(gitDir)===directory &&
    (await lstat(directory)).isDirectory(), 'Integration workspace is outside the managed job');
  // The checkout may have a custom hooks path. Its contents cannot be
  // replaced by the untrusted patch, even with a successful test run.
  let changed;
  const state=job.integration ||= {};
  check(!state.pending || state.pending.operation===operation && state.pending.binding===key,
    'Reconcile the previous integration before continuing');
  check(!push || state.merged===headSha,'Merge the verified candidate before pushing');
  async function inspect({clean=true} = {}) {
    requireCandidate(job);
    check(key===binding(job) && await realpath(repository)===repository &&
      basename(dirname(workspace))===job.id && workspace===join(dirname(workspace),'candidate') &&
      gitDir===join(dirname(workspace),'git') && (await lstat(workspace)).isDirectory() &&
      (await lstat(gitDir)).isDirectory(), 'Invalid integration paths');
    await verify();
    check(key===binding(job),'Candidate identity changed');
    requireCandidate(job);
    check(await privateGit.privateGit(job,['rev-parse','HEAD'])===headSha &&
      await privateGit.privateGit(job,['rev-parse',headSha+'^{tree}'])===treeSha &&
      await privateGit.privateGit(job,['show','-s','--format=%P',headSha])===baseSha, 'Candidate ancestry changed');
    check(await git(['rev-parse','--show-toplevel'])===repository &&
      await git(['symbolic-ref','HEAD'])===ref,'Target branch changed or detached');
    changed ??= await privateGit.changed(job);
    const hooks = await git(['rev-parse','--path-format=absolute','--git-path','hooks']);
    check(!changed.some(name=>{
      const path=join(repository,name);
      return path===hooks || path.startsWith(hooks+'/') || hooks.startsWith(path+'/');
    }),'Cannot change active Git hooks in an integration candidate');
    if (clean) check(!await git(['status','--porcelain=v1','-z','--untracked-files=all','--ignore-submodules=none']),
      'Target repository has uncommitted changes');
    return git(['rev-parse','--verify','HEAD']);
  }
  const source=await inspect({clean:false});
  const complete=async()=>{
    check(await inspect()===headSha,'Local integration readback failed');
    await verifyGate(job,state.gate);
    if (push) state.pushed=headSha;
    else state.merged=headSha;
    delete state.pending;
    await save(job);
    return state;
  };
  if (!push && source===headSha) {
    check(state.merged===headSha || state.pending?.operation==='merge','Unrecognized local integration');
    return complete();
  }
  check(source===(push ? headSha:baseSha) && (push || !state.merged),'Local branch moved');
  const remote=push ? await targetRemote(git) : null;
  if(push) {
    await verifyGate(job,state.gate);
    check(!state.remoteHash || state.remoteHash===remote.fingerprint,'Remote changed after approval');
  }
  const destinationCurrent=async()=>check((await targetRemote(git)).fingerprint===remote.fingerprint,'Push destination changed');
  const remoteHead=async()=>{
    await destinationCurrent();
    const row=await git(['ls-remote','--exit-code','--refs',remote.url,ref]);
    const [commit,name]=row.split('\t');
    check(sha(commit) && name===ref,'Unexpected remote branch response');
    return commit;
  };
  if (push && (state.pushed || state.pending)) {
    if (await remoteHead()===headSha) return complete();
    check(!state.pushed,'Remote no longer matches pushed candidate');
  }
  check(await confirm({operation,repository,branch,baseSha,headSha,remote:remote?.label})===true,
    'Integration confirmation declined');
  check(await inspect()===source,'Source changed while awaiting approval');
  if (push) {
    await destinationCurrent();
    check(await remoteHead()===baseSha,'Remote branch differs from the tested baseline');
    state.remoteHash=remote.fingerprint;
  } else state.gate=await validate(job,privateGit,runner);
  state.pending={operation,binding:key,approvedAt:new Date().toISOString()};
  await save(job);
  if (!push) {
    // Fetch only the immutable object, without updating any remote tracking refs.
    check(await inspect()===baseSha,'Local branch changed after verification');
    check(await git(['ls-remote','--get-url',gitDir])===gitDir,'Managed source is rewritten');
    await git(['fetch','--no-prune','--no-tags','--no-recurse-submodules','--no-write-fetch-head','--no-auto-maintenance','--',gitDir,headSha]);
  }
  await verifyGate(job,state.gate);
  check(await inspect()===source,'Local branch changed before integration');
  if (push) {
    await destinationCurrent();
    await git(['push','--no-follow-tags','--recurse-submodules=no','--',remote.url,headSha+':'+ref]);
    check(await remoteHead()===headSha,'Remote push readback failed');
  } else await git(['merge','--ff-only','--no-autostash','--no-overwrite-ignore','--',headSha]);
  return complete();
}
