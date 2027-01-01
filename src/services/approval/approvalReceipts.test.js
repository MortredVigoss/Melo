import test from 'node:test';
import assert from 'node:assert/strict';
import fs, {mkdtemp, readFile, realpath, rm} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createApproval, executeApproval, rejectApproval} from './approvalMutations.js';
import {recoverApprovalRuns} from '../../domain/approval/approvalService.js';
import {loadState, updateStateAtomically} from '../../state/stateStore.js';
import {createRequestContext} from '../../runtime/requestContext.js';
import {runWithRequestContext} from '../../runtime/requestScope.js';

async function fixture(t, reply) {
  const home = await realpath(await mkdtemp(join(tmpdir(),'melo-approval-receipt-')));
  t.after(()=>rm(home,{recursive:true, force:true}));
  const context = createRequestContext({home,interfaceLanguage:'zh'});
  const scoped = fn => runWithRequestContext(context,fn);
  const read = () => loadState({home});
  const update = change => updateStateAtomically(change,{home});
  const requests = [];
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    requests.push({url,options});
    return reply();
  });
  await update(s=>{
    s.settings.enabledConnectorIds=['target'];
    s.externalConnectors=[{id:'target',name:'Example',endpoint:'https://fixture.invalid',
      manifest:{tools:[{name:'publish'}]},authToken:'sample-private-value'}];
    s.approvals=[];
  });
  async function make() {
    const bootstrap = await scoped(()=>createApproval({kind:'external-tool',projectId:null,
      payload:{connectorId:'target',toolName:'publish',input:{item:'A'}}}));
    const id = bootstrap.approvals.find(a=>a.status==='pending').id;
    return {id, execute:()=>scoped(()=>executeApproval(id)), reject:()=>scoped(()=>rejectApproval(id))};
  }
  return {home, requests, read, update, make,...await make()};
}

const outcomes = [
  ['lost response',()=>{throw new TypeError('network unavailable');},'uncertain'],
  ['truncated body',()=>new Response('{"output":'),'uncertain'],
  ['nonterminal status',()=>Response.json({status:'running',ok:true,output:'processing'}),'uncertain'],
  ['async accepted',()=>Response.json({ok:true},{status:202}),'uncertain'],
  ['partial response',()=>Response.json({output:'partial'},{status:206}),'uncertain'],
  ['no evidence',()=>Response.json({}),'uncertain'],
  ['conflicting flags',()=>Response.json({success:true,isError:true}),'uncertain'],
  ['malformed flag',()=>Response.json({success:'false',output:'err'}),'uncertain'],
  ['server failure',()=>new Response('sample-private-value',{status:503}),'uncertain'],
  ['HTTP rejection',()=>new Response('sample-private-value',{status:403}),'failed'],
  ['reported denial',()=>Response.json({ok:false,output:'refused'}),'failed'],
  ['negative status',()=>Response.json({status:'failed'}),'failed'],
  ['output only',()=>Response.json({output:'receipt'}),'approved'],
  ['typed output',()=>Response.json({output:{count:0}}),'approved'],
  ['status only',()=>Response.json({status:'completed'}),'approved'],
];
for (const [label,response,status] of outcomes) {
  test('approval receipt and replay: '+label,async t=>{
    const f=await fixture(t,response);
    if(status==='approved') await f.execute();
    else await assert.rejects(f.execute,{code:status==='failed'?'CONNECTOR_REPORTED_FAILURE':'CONNECTOR_OUTCOME_UNKNOWN'});
    await f.update(recoverApprovalRuns);
    const state=await f.read(), [approval]=state.approvals, [run]=state.externalToolRuns;
    assert.equal(approval.status,status);
    assert.equal(run.approvalId,f.id);
    assert.equal(run.outcome,status);
    assert.equal(run.success,status==='approved');
    assert.equal(Boolean(run.executedAt),status==='approved');
    assert.equal(approval.executedAt,run.executedAt);
    assert.ok(Date.parse(run.attemptedAt));
    assert.doesNotMatch(run.output+approval.resultSummary,/sample-private-value/);
    if(status==='approved') assert.equal((await f.execute()).replayed,true);
    else await assert.rejects(f.execute,{code:'APPROVAL_NOT_PENDING'});
    assert.equal(f.requests.length,1);
    assert.equal(f.requests[0].options.redirect,'error');
    assert.equal((await f.read()).externalToolRuns.length,1);
  });
}

for (const [what,mutate] of [
  ['enabled',s=>{s.settings.enabledConnectorIds=[];}],
  ['account',s=>{s.externalConnectors[0].authToken='other-account';}],
  ['destination',s=>{s.externalConnectors[0].invokePath='/other-action';}],
  ['tool',s=>{s.externalConnectors[0].manifest.tools=[];}],
  ['input',s=>{s.approvals[0].payload.input.item='B';}],
]) {
  test('approval refuses changed '+what+' before dispatch',async t=>{
    const f=await fixture(t,()=>Response.json({ok:true}));
    await f.update(mutate);
    await assert.rejects(f.execute,{code:'CONNECTOR_CHANGED'});
    assert.equal(f.requests.length,0);
  });
}

test('approval denial never starts HTTP and two later approvals may execute identical actions',async t=>{
  const f=await fixture(t,()=>Response.json({ok:true}));
  await f.reject();
  await assert.rejects(f.execute,{code:'APPROVAL_NOT_PENDING'});
  assert.equal(f.requests.length,0);
  const second=await f.make();
  await second.execute();
  const third=await f.make();
  await third.execute();
  assert.equal(f.requests.length,2);
  const state=await f.read();
  assert.deepEqual(new Set(state.externalToolRuns.map(row=>row.approvalId)),new Set([second.id,third.id]));
});

test('an unsupported stored approval status cannot create permission to execute',async t=>{
  const f=await fixture(t,()=>Response.json({ok:true}));
  await f.update(state=>{state.approvals[0].status='newer-terminal';});
  await assert.rejects(f.execute,{code:'APPROVAL_NOT_PENDING'});
  assert.equal(f.requests.length,0);
});

// Inject a failure in the manifest swap, after the simulated service returned.
// The only safe retry is the original receipt transaction.
for (const sticky of [false,true]) test('post-success storage failure, persistent='+sticky,async t=>{
  const f=await fixture(t,()=>Response.json({output:'saved'}));
  let faults=0;
  const rename=fs.rename;
  const failing=t.mock.method(fs,'rename',async(from,to)=>{
    if(to===join(f.home,'desktop','state.json') && (!faults || sticky)) {
      const next=JSON.parse(await readFile(from,'utf8'));
      if(next.approvals?.some(row=>row.id===f.id && row.status==='approved')) {
        faults++;
        throw Object.assign(new Error('disk fault'),{code:'EIO'});
      }
    }
    return rename(from,to);
  });
  syncBuiltinESMExports();
  try {
    if(sticky) await assert.rejects(f.execute,{code:'CONNECTOR_OUTCOME_UNKNOWN'});
    else assert.equal((await f.execute()).toolRun.output,'saved');
  } finally {
    failing.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(faults>0);
  const script=`
    import {executeApproval} from './src/services/approval/approvalMutations.js';
    import {recoverApprovalRuns} from './src/domain/approval/approvalService.js';
    import {updateStateAtomically,loadState} from './src/state/stateStore.js';
    globalThis.fetch=async()=>{throw Error('Unexpected redispatch')};
    await updateStateAtomically(recoverApprovalRuns);
    let seen;
    try { seen=(await executeApproval(process.argv[1])).replayed; }
    catch(error) {seen=error.code;}
    const state=await loadState();
    console.log(JSON.stringify([state.approvals[0].status,seen,state.externalToolRuns.length]));
  `;
  const restarted=await promisify(execFile)(process.execPath,['--input-type=module','-e',script,f.id],{
    cwd:new URL('../../../',import.meta.url),timeout:30000,
    env:{PATH:process.env.PATH,HOME:f.home,MELO_HOME:f.home,MELO_TEST_MODE:'1',MELO_DREAMING_ENABLED:'0',MELO_MEMORY_RUNTIME:'0'},
  });
  assert.deepEqual(JSON.parse(restarted.stdout.trim().split('\n').at(-1)),
    sticky ? ['uncertain','APPROVAL_NOT_PENDING',0] : ['approved',true,1]);
  assert.equal(f.requests.length,1);
});

test('revocation queued after the running claim and before final admission prevents POST',async t=>{
  const f=await fixture(t,()=>Response.json({ok:true}));
  const invoked=assert.rejects(f.execute,{code:'CONNECTOR_CHANGED'});
  await f.update(s=>{
    assert.equal(s.approvals[0].status,'running');
    s.settings.enabledConnectorIds=[];
  });
  await invoked;
  assert.equal(f.requests.length,0);
  assert.equal((await f.read()).approvals[0].status,'failed');
});

test('legacy pending connector needs fresh authorization, while a completed one still replays',async t=>{
  const f=await fixture(t,()=>Response.json({output:'done'}));
  await f.update(state=>{delete state.approvals[0].connectorBinding;});
  await assert.rejects(f.execute,{code:'CONNECTOR_CHANGED'});
  assert.equal(f.requests.length,0);
  await f.reject();
  const current=await f.make();
  const result=await current.execute();
  assert.ok(!('connectorBinding' in result.bootstrap.approvals[0]));
  await f.update(state=>{delete state.approvals.find(a=>a.id===current.id).connectorBinding;});
  assert.equal((await current.execute()).replayed,true);
  assert.equal(f.requests.length,1);
});

test('a changed connector after POST keeps the original receipt without overwriting newer settings',async t=>{
  const f=await fixture(t,async()=>{
    await f.update(state=>{
      const target=state.externalConnectors[0];
      target.invokePath='/replacement';
      target.lastStatus='idle';
    });
    return Response.json({output:'done sample-private-value'});
  });
  const result=await f.execute();
  const state=await f.read();
  assert.equal(f.requests.length,1);
  assert.equal(state.approvals[0].status,'approved');
  assert.equal(state.externalConnectors[0].lastStatus,'idle');
  assert.equal(state.externalConnectors[0].invokePath,'/replacement');
  assert.equal(state.externalToolRuns[0].approvalId,f.id);
  assert.doesNotMatch(result.toolRun.output,/sample-private-value/);
});

test('approval replay and connector edits never expose, clear or send private binding fields',async t=>{
  const f=await fixture(t,()=>Response.json({output:'accepted sample-private-value'}));
  const {updateExternalConnector}=await import('../connector/externalConnectorMutations.js');
  const context=createRequestContext({home:f.home});
  const saved=await runWithRequestContext(context,()=>updateExternalConnector('target',{description:'edited',authToken:''}));
  const first=await f.execute();
  const replay=await f.execute();
  for (const result of [saved,first,replay]) {
    assert.doesNotMatch(JSON.stringify(result),/sample-private-value|connectorBinding/);
  }
  assert.equal(replay.replayed,true);
  assert.equal(f.requests.length,1);
  const {options}=f.requests[0];
  assert.equal(options.headers.authorization,'Bearer sample-private-value');
  assert.doesNotMatch(options.body,/connectorBinding|sample-private-value/);
  const state=await f.read();
  assert.equal(state.externalConnectors[0].authToken,'sample-private-value');
  assert.equal(state.externalConnectors[0].description,'edited');
});

async function localApproval(t,kind,payload) {
  const home=await realpath(await mkdtemp(join(tmpdir(),'melo-local-receipt-')));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const workspace=join(home,'project');
  await fs.mkdir(workspace);
  const context=createRequestContext({home,interfaceLanguage:'zh'});
  const scoped=fn=>runWithRequestContext(context,fn);
  const update=fn=>updateStateAtomically(fn,{home});
  await update(s=>{
    s.projects=[{id:'p',workspacePath:workspace,name:'Local'}];
    s.artifacts=[{id:'art',projectId:'p',title:'Result',kind:'note',content:'published'}];
    s.approvals=[];
    s.settings.selectedFilePath=null;
  });
  const {approvals}=await scoped(()=>createApproval({kind,payload,projectId:'p'}));
  const execute=()=>scoped(()=>executeApproval(approvals[0].id));
  return {home,workspace,execute,update,read:()=>loadState({home})};
}

for (const [kind,payload] of [
  ['command',{templateId:'pwd'}],
  ['file-save',{filePath:'target.txt',content:'published'}],
  ['artifact-apply',{filePath:'target.txt',artifactId:'art'}],
]) {
  test(kind+' cannot turn a successful action into a failure if workspace metadata cannot be saved',async t=>{
    const f=await localApproval(t,kind,payload);
    const rename=fs.rename;
    let unpublished;
    const fault=t.mock.method(fs,'rename',async(from,to)=>{
      if(!unpublished && to===join(f.home,'desktop','state.json')){
        const next=JSON.parse(await readFile(from,'utf8'));
        if(next.approvals[0].status==='running' && (kind==='command'
          ? next.commandRuns?.[0]?.success : next.settings.selectedFilePath===payload.filePath)) {
          unpublished=next;
          throw Object.assign(new Error('storage unavailable'),{code:'EIO'});
        }
      }
      return rename(from,to);
    });
    syncBuiltinESMExports();
    let error;
    try { await f.execute(); } catch(e){error=e;}
    finally {fault.mock.restore();syncBuiltinESMExports();}
    assert.ok(unpublished);
    if(kind==='command') assert.equal(unpublished.commandRuns[0].output,f.workspace);
    else assert.equal(await readFile(join(f.workspace,payload.filePath),'utf8'),'published');
    assert.equal((await f.read()).approvals[0].status,'uncertain');
    assert.equal(error?.code,'APPROVAL_OUTCOME_UNKNOWN');
    await f.update(recoverApprovalRuns);
    if(kind!=='command') await fs.writeFile(join(f.workspace,payload.filePath),'updated');
    await assert.rejects(f.execute,{code:'APPROVAL_NOT_PENDING'});
    if(kind==='command') assert.equal((await f.read()).commandRuns.length,0);
    else assert.equal(await readFile(join(f.workspace,payload.filePath),'utf8'),'updated');
  });
}

test('unstarted invalid command, invalid target and explicit command failure remain failed',async t=>{
  await assert.rejects(localApproval(t,'file-save',{filePath:'',content:'not saved'}),/File path is required/);
  for (const [kind,payload] of [
    ['command',{templateId:'unknown'}],
    ['command',{templateId:'git-status'}],
  ]) {
    const f=await localApproval(t,kind,payload);
    if(payload.templateId==='git-status') {
      // A test temp directory may live inside a git checkout.
      await fs.writeFile(join(f.workspace,'.git'),'invalid test repository');
      assert.equal((await f.execute()).commandRun.success,false);
    } else await assert.rejects(f.execute());
    assert.equal((await f.read()).approvals[0].status,'failed');
    await assert.rejects(f.execute,{code:'APPROVAL_NOT_PENDING'});
  }
});

test('a write error during staging preserves target absence and is not automatically retried',async t=>{
  const sync=(await import('node:fs')).default;
  const f=await localApproval(t,'file-save',{filePath:'target.txt',content:'replacement'});
  const target=join(f.workspace,'target.txt');
  let writes=0;
  const write=sync.writeSync;
  const fault=t.mock.method(sync,'writeSync',(...args)=>{
    if(Buffer.isBuffer(args[1]) && args[1].toString()==='replacement'){
      writes++;
      throw Object.assign(new Error('short write'),{code:'ENOSPC'});
    }
    return write(...args);
  });
  try {
    await assert.rejects(f.execute,{code:'ENOSPC'});
    await assert.rejects(fs.stat(target),{code:'ENOENT'});
    await assert.rejects(f.execute,{code:'APPROVAL_NOT_PENDING'});
    assert.equal(writes,1);
    assert.equal((await f.read()).approvals[0].status,'failed');
  } finally {fault.mock.restore();}
});

test('permanent receipt storage outage preserves the post-write warning and running claim for recovery',async t=>{
  const f=await localApproval(t,'file-save',{filePath:'target.txt',content:'first'});
  const target=join(f.workspace,'target.txt');
  const rename=fs.rename;
  const fault=t.mock.method(fs,'rename',async(from,to)=>{
    if(to===join(f.home,'desktop','state.json') && await fs.stat(target).catch(()=>null)) {
      throw Object.assign(new Error('disk fault'),{code:'EIO'});
    }
    return rename(from,to);
  });
  syncBuiltinESMExports();
  try { await assert.rejects(f.execute,{code:'APPROVAL_OUTCOME_UNKNOWN'}); }
  finally {fault.mock.restore();syncBuiltinESMExports();}
  assert.equal((await f.read()).approvals[0].status,'running');
  await f.update(recoverApprovalRuns);
  assert.equal((await f.read()).approvals[0].status,'uncertain');
  await assert.rejects(f.execute,{code:'APPROVAL_NOT_PENDING'});
  assert.equal(await readFile(target,'utf8'),'first');
});

for (const change of ['toggle','settings','account','endpoint','tool']) test('restoring connector values cannot revive prior authority: '+change, async t=>{
  const f=await fixture(t,()=>Response.json({ok:true,output:'ok'}));
  const {toggleConnector,updateDesktopSettings}=await import('../settings/desktopSettings.js');
  const {updateExternalConnector}=await import('../connector/externalConnectorMutations.js');
  const edit=patch=>updateExternalConnector('target',patch);
  const before=(await f.read()).externalConnectors[0];
  await runWithRequestContext(createRequestContext({home:f.home}),async()=>{
    if (change==='toggle') {
      await toggleConnector('target');
      await toggleConnector('target');
    } else if (change==='settings') {
      await updateDesktopSettings({enabledConnectorIds:[]});
      await updateDesktopSettings({enabledConnectorIds:['target']});
    } else {
      const update={account:{authToken:'new-test-account'}, endpoint:{endpoint:'https://new.invalid'}, tool:{manifest:{tools:[]}}}[change];
      await edit(update);
      const view=await edit({...before,authorizationRevision:before.authorizationRevision});
      assert.equal(JSON.stringify(view).includes('authorizationRevision'),false);
    }
  });
  await assert.rejects(f.execute,{code:'CONNECTOR_CHANGED'});
  assert.equal(f.requests.length,0);
  const fresh=await f.make();
  await fresh.execute();
  assert.equal(f.requests.length,1);
  assert.doesNotMatch(f.requests[0].options.body,/authorizationRevision|connectorBinding/);
});
