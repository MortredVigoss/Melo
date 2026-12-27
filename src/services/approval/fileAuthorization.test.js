import {readWorkspaceFile,listWorkspaceEntries} from '../workspace/workspaceFiles.js';
import {saveWorkspaceFile,applyArtifactToWorkspaceFile} from '../workspace/workspaceMutations.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import {renameSync,writeFileSync} from 'node:fs';
import {_raw as dirfd} from '../../safety/dirfdOps.js';
import {mkdtemp,rm,readFile,writeFile,mkdir,access,realpath,rename,symlink} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {loadState,updateStateAtomically} from '../../state/stateStore.js';
import {createRequestContext} from '../../runtime/requestContext.js';
import {runWithRequestContext} from '../../runtime/requestScope.js';
import {createApproval,executeApproval} from './approvalMutations.js';
const profile={id:'main',capabilities:{network:true,readFiles:true,writeFiles:true,runCommands:true,mcpServers:[],skills:[],connectors:[]}};
async function fixture(t) {
  const home=await realpath(await mkdtemp(join(tmpdir(),'melo-file-approval-')));
  t.after(()=>rm(home,{force:true,recursive:true}));
  const ctx=createRequestContext({home,chatId:'only',env:{MELO_TEST_MODE:'1',MELO_MEMORY_RUNTIME:'0'}});
  const scoped=fn=>runWithRequestContext(ctx,fn);
  const update=fn=>scoped(()=>updateStateAtomically(fn));
  const read=()=>scoped(()=>loadState());
  await update(s=>{
    s.chats=[{id:'only',mode:'chat',title:'fixture',projectId:null,agentId:'main',messages:[]}];
    s.settings.selectedChatId='only';
    s.agentProfiles.main=profile;
    s.approvals=[];
  });
  async function make(input){
    const bootstrap=await scoped(()=>createApproval({...input,chatId:'only',projectId:null}));
    const approval=(await read()).approvals.find(a=>a.status==='pending');
    assert.ok(approval);
    return {approval,bootstrap,execute:()=>scoped(()=>executeApproval(approval.id))};
  }
  return {home,make,update,read,scoped};
}

async function projectFixture(t) {
  const f = await fixture(t);
  const root = join(f.home, 'project'), filePath = 'private-notes.txt';
  await mkdir(root);
  await writeFile(join(root,filePath),'original');
  await f.update(s => {
    s.projects = [{id:'P',name:'private project',workspacePath:root,summary:'sensitive overview',instructions:'sensitive instructions'}];
    s.chats[0].projectId = 'P';
    s.settings.selectedFilePath = filePath;
    s.artifacts = [{id:'art',projectId:'P',title:'sample',content:'published'}];
  });
  const open=async (name=filePath)=>readWorkspaceFile(root,name);
  return {...f,root,filePath,open};
}

for (const [kind,change,boundary] of [
  ['file-save','relocated','claim'],
  ['artifact-apply','relocated','dispatch'],
  ['file-save','replaced','dispatch'],
  ['artifact-apply','edited','claim'],
  ['file-save','edited','dispatch'],
  ['file-save','late creation','claim'],
  ['artifact-apply','artifact update','dispatch'],
  ['file-save','permission','dispatch'],
  ['file-save','unbound','claim'],
  ['file-save','payload','claim'],
  ['file-save','agent','dispatch'],
  ['file-save','symlink','dispatch'],
]) test('file approval protects '+kind+' from '+change+' at '+boundary,async t => {
  const f = await projectFixture(t);
  const path = join(f.root,f.filePath), other = join(f.home,'other');
  const payload = {filePath:f.filePath,...(kind==='file-save' ? {content:'draft'} : {artifactId:'art'})};
  if (change==='late creation') await rm(path);
  else payload.fileVersion=(await f.open()).fileVersion;
  const {approval,execute} = await f.make({kind,payload});
  if (change==='replaced') await rename(f.root,other);
  else await mkdir(other);
  if (change==='replaced') await mkdir(f.root);
  if (change==='replaced' || change==='edited' || change==='late creation') await writeFile(path,'modified');
  if (change!=='replaced') await writeFile(join(other,f.filePath),'unrelated');
  if (change==='symlink') {
    await rm(path);
    await symlink(join(other,f.filePath),path);
  }
  await f.update(s=>{
    if (boundary==='dispatch') s.approvals[0].status='running';
    if (change==='relocated') s.projects[0].workspacePath=other;
    if (change==='permission') s.agentProfiles.main.capabilities.writeFiles=false;
    if (change==='agent') {
      s.agentProfiles.research={...profile,id:'research'};
      s.chats[0].agentId='research';
    }
    if (change==='unbound') delete s.approvals[0].payload.fileBinding;
    if (change==='payload') s.approvals[0].payload.content='new draft';
    if (change==='artifact update') s.artifacts[0].content='modified artifact';
  });
  const readBoth = () => Promise.all([path,join(other,f.filePath)].map(file => readFile(file,'utf8')));
  const before = await readBoth();
  const write = kind==='file-save' ? saveWorkspaceFile : applyArtifactToWorkspaceFile;
  const start = boundary==='claim' ? execute : () => f.scoped(()=>write(approval.payload,approval.id));
  await assert.rejects(start,e=>['WORKSPACE_CHANGED','APPROVAL_CHANGED','CAPABILITY_DENIED'].includes(e.code));
  assert.deepEqual(await readBoth(),before);
  assert.equal((await f.read()).approvals[0].executedAt,null);
});

test('unchanged approval writes the reviewed target once, hides the binding and applies the reviewed artifact',async t=>{
  const f=await projectFixture(t);
  for (const [kind,fields,expected] of [
    ['file-save',{content:'draft'},'draft'],
    ['artifact-apply',{artifactId:'art'},'published'],
  ]) {
    const {execute,bootstrap,approval}=await f.make({kind,payload:{filePath:f.filePath,fileVersion:(await f.open()).fileVersion,...fields}});
    assert.ok(approval.payload.fileBinding);
    assert.equal(bootstrap.approvals.find(a=>a.id===approval.id).payload.fileBinding,undefined);
    await execute();
    assert.equal(await readFile(join(f.root,f.filePath),'utf8'),expected);
    assert.equal((await execute()).replayed,true);
  }
});

test('unassigned chat approval can create a file only under its own workspace',async t=>{
  const f=await fixture(t);
  const {execute}=await f.make({kind:'file-save',payload:{filePath:'notes/draft.txt',content:'text'}});
  const folder=join(f.home,'workspaces','chats','only');
  await assert.rejects(access(folder),{code:'ENOENT'});
  await execute();
  assert.equal(await readFile(join(folder,'notes','draft.txt'),'utf8'),'text');
});

for (const exists of [true,false]) test('file descriptor rejects a replacement immediately before open, existing='+exists,async t=>{
  const f=await projectFixture(t);
  const path=join(f.root,f.filePath);
  if (!exists) await rm(path);
  const fileVersion=exists?(await f.open()).fileVersion:undefined;
  const {execute}=await f.make({kind:'file-save',payload:{filePath:f.filePath,fileVersion,content:'draft'}});
  const openat=dirfd.openat;
  let opens=0;
  t.mock.method(dirfd,'openat',(...args)=>{
    if (args[1]===f.filePath && ++opens===1) {
      if (exists) renameSync(path,path+'.original');
      writeFileSync(path,'replaced');
    }
    return openat(...args);
  });
  await assert.rejects(execute,{code:'WORKSPACE_CHANGED'});
  assert.equal(opens,1);
  assert.equal(await readFile(path,'utf8'),'replaced');
  if (exists) assert.equal(await readFile(path+'.original','utf8'),'original');
  assert.equal((await f.read()).approvals[0].executedAt,null);
});

test('a project-only approval for a missing file detects a replaced directory with the same name',async t=>{
  const f=await projectFixture(t);
  const created=await f.scoped(()=>createApproval({kind:'file-save',projectId:'P',payload:{filePath:'new.txt',content:'draft'}}));
  await rename(f.root,f.root+'-old');
  await mkdir(f.root);
  await assert.rejects(f.scoped(()=>executeApproval(created.approvals[0].id)),{code:'WORKSPACE_CHANGED'});
  for (const root of [f.root,f.root+'-old']) await assert.rejects(access(join(root,'new.txt')),{code:'ENOENT'});
});

for (const kind of ['file-save','artifact-apply']) {
  for (const change of ['modified','deleted','relocated','omitted version','partial','binary','other path']) {
    test('file approval rejects '+kind+' changed before request: '+change,async t=>{
      const f=await projectFixture(t);
      const path=join(f.root,f.filePath);
      const other=join(f.root,' '+f.filePath);
      await writeFile(other,'other');
      const file=await f.open();
      assert.ok(file.fileVersion);
      let fileVersion=file.fileVersion;
      if(change==='modified') await writeFile(path,'modified');
      if(change==='deleted') await rm(path);
      if(change==='partial') await writeFile(path,'a'.repeat(18001)+'tail');
      if(change==='binary') await writeFile(path,Buffer.from([65,0,255]));
      if(change==='relocated') {
        await rename(f.root,f.root+'-old');await mkdir(f.root);
        await writeFile(path,'original');
      }
      if(change==='other path') fileVersion=(await f.open(' '+f.filePath)).fileVersion;
      if(change==='omitted version') fileVersion=undefined;
      const before=await readFile(path).catch(()=>null);
      const payload={filePath:f.filePath,fileVersion,content:'draft',artifactId:'art'};
      await assert.rejects(f.make({kind,payload}),{code:'WORKSPACE_CHANGED'});
      assert.equal((await f.read()).approvals.length,0);
      assert.deepEqual(await readFile(path).catch(()=>null),before);
    });
  }

  test('file approval preserves exact whitespace-distinct path for '+kind,async t=>{
    const f=await projectFixture(t);
    const filePath=' '+f.filePath+' ';
    const path=join(f.root,filePath);
    await writeFile(path,'untouched');
    const {fileVersion}=await f.open(filePath);
    const {execute,approval}=await f.make({kind,payload:{filePath,fileVersion,content:'draft',artifactId:'art'}});
    assert.equal(approval.payload.filePath,filePath);
    const result=await execute();
    assert.equal(result.workspace.selectedFilePath,filePath);
    assert.equal(await readFile(path,'utf8'),kind==='file-save'?'draft':'published');
    assert.equal(await readFile(join(f.root,f.filePath),'utf8'),'original');
  });
}

test('a competing approved edit cannot be applied after the first publication',async t=>{
  const f=await projectFixture(t);
  const {fileVersion}=await f.open();
  const save=content=>f.make({kind:'file-save',payload:{filePath:f.filePath,fileVersion,content}});
  const first=await save('won');
  const second=await save('lost');
  const result=await first.execute();
  assert.equal(result.publishedVersion,(await f.open()).fileVersion);
  await assert.rejects(second.execute,{code:'WORKSPACE_CHANGED'});
  assert.equal(await readFile(join(f.root,f.filePath),'utf8'),'won');
});

test('failure after exchange preserves a recoverable original and does not allow replay',async t=>{
  const f=await projectFixture(t);
  const {fileVersion}=await f.open();
  const {execute}=await f.make({kind:'file-save',payload:{filePath:f.filePath,fileVersion,content:'new'}});
  const fs=(await import('node:fs')).default;
  const sync=fs.fsyncSync;
  const dir=await fs.promises.stat(f.root);
  let attempted=0;
  t.mock.method(fs,'fsyncSync',fd=>{
    const current=fs.fstatSync(fd);
    if (current.dev===dir.dev && current.ino===dir.ino) {
      attempted++;
      throw Object.assign(new Error('directory sync failed'),{code:'EIO'});
    }
    return sync(fd);
  });
  await assert.rejects(execute,{code:'FILE_OUTCOME_UNKNOWN'});
  t.mock.restoreAll();
  const row=(await f.read()).approvals[0];
  assert.equal(attempted,1);
  assert.equal(row.status,'uncertain');
  await assert.rejects(execute,{code:'APPROVAL_NOT_PENDING'});
  assert.equal(await readFile(join(f.root,f.filePath),'utf8'),'new');
  const backup=(await fs.promises.readdir(f.root)).find(name=>name!==f.filePath);
  assert.ok(backup && row.resultSummary.includes(backup));
  assert.deepEqual((await listWorkspaceEntries(f.root)).filePaths,[f.filePath]);
  assert.equal(await readFile(join(f.root,backup),'utf8'),'original');
});

for (const kind of ['file-save','artifact-apply']) {
  test(kind+' disk failure rejects publication and preserves original across replay attempts',async t=>{
    const f=await projectFixture(t);
    const {fileVersion}=await f.open();
    const {execute}=await f.make({kind,payload:{filePath:f.filePath,fileVersion,content:'draft',artifactId:'art'}});
    let attempts=0;
    t.mock.method(dirfd,'publishAt',()=>{
      attempts++;
      throw Object.assign(new Error('no space'),{code:'ENOSPC'});
    });
    await assert.rejects(execute,{code:'ENOSPC'});
    const row=(await f.read()).approvals[0];
    assert.equal(row.status,'failed');
    assert.equal(row.executedAt,null);
    await assert.rejects(execute,{code:'APPROVAL_NOT_PENDING'});
    assert.equal(attempts,1);
    assert.equal(await readFile(join(f.root,f.filePath),'utf8'),'original');
  });
}


for(const kind of ['file-save','artifact-apply']) test(kind+' reports the published path after switching workspaces',async t=>{
  const f=await projectFixture(t);
  const {fileVersion}=await f.open();
  const {approval,execute}=await f.make({kind,payload:{filePath:f.filePath,fileVersion,content:'new',artifactId:'art'}});
  const second=join(f.home,'other');
  await mkdir(second);
  await writeFile(join(second,'visible.txt'),'unchanged');
  await f.update(s=>{
    s.projects.push({id:'other',workspacePath:second,name:'other'});
    s.chats.push({id:'second',projectId:'other',title:'Other',mode:'chat',agentId:'main',messages:[]});
    s.settings.selectedProjectId='other';
    s.settings.selectedChatId='second';
    s.settings.selectedFilePath='visible.txt';
  });
  const result=await execute();
  assert.equal(await readFile(join(f.root,f.filePath),'utf8'),kind==='file-save'?'new':'published');
  assert.equal(await readFile(join(second,'visible.txt'),'utf8'),'unchanged');
  assert.equal(result.bootstrap.approvals.find(a=>a.id===approval.id).resultSummary,f.filePath);
  assert.equal((await f.read()).settings.selectedFilePath,'visible.txt');
  assert.equal((await execute()).replayed,true);
});
