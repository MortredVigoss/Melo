import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, readdir, readFile, writeFile, realpath, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { _raw } from '../../safety/dirfdOps.js';
import { readWorkspaceFile, workspaceWriteTarget, writeBoundWorkspaceFile } from './workspaceFiles.js';

async function fixture(t, { exists = true, original = 'original' } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'melo-publish-')));
  const filePath = ' notes.txt ';
  const path = join(root,filePath);
  t.after(() => rm(root,{recursive:true,force:true}));
  if (exists) await writeFile(path,original,{mode:0o750});
  const target = workspaceWriteTarget(root,filePath);
  const fileVersion=exists ? (await readWorkspaceFile(root,filePath)).fileVersion : undefined;
  return { root, path, filePath, target, save: () => writeBoundWorkspaceFile(target, '新内容\nsecond line',fileVersion) };
}

for (const [label, original] of [
  ['over character limit', '字'.repeat(18001)+'tail'],
  ['over byte limit', 'a'.repeat(80000)+'tail'],
  ['binary', Buffer.from([0,1,2])],
  ['non-UTF8', Buffer.from([0xff,0xa0])],
]) test('partial or non-text preview gives no write version: '+label,async t=>{
  const {root,path,filePath}=await fixture(t,{original});
  const file=await readWorkspaceFile(root,filePath);
  assert.equal(file.fileVersion,null);
  assert.ok(file.isBinary || file.truncated);
  assert.deepEqual(await readFile(path),Buffer.from(original));
});

test('complete read version is stable, distinct by path and changes after an edit',async t=>{
  const {root,path,filePath}=await fixture(t);
  const version=async name=>(await readWorkspaceFile(root,name)).fileVersion;
  const first=await version(filePath);
  assert.ok(first);
  await writeFile(path.trimEnd(),'original');
  assert.equal(await version(filePath),first);
  assert.notEqual(await version(filePath.trimEnd()),first);
  await writeFile(path,'modified');
  assert.notEqual(await version(filePath),first);
});

for (const exists of [true,false]) {
  for (const fault of ['short write then ENOSPC','zero progress','fsync','publish']) {
    test('atomic preparation failure preserves target: '+fault+', exists='+exists,async t=>{
      const {root,path,filePath,save}=await fixture(t,{exists});
      const write=fs.writeSync;
      let attempts=0;
      const failed=()=>{throw Object.assign(new Error('no space'),{code:'ENOSPC'});};
      if(fault==='fsync') t.mock.method(fs,'fsyncSync',failed);
      else if(fault==='publish') t.mock.method(_raw,'publishAt',failed);
      else t.mock.method(fs,'writeSync',(fd,buf,start,len,pos)=>{
        if(fault==='zero progress') return 0;
        if(attempts++) return failed();
        return write(fd,buf,start,Math.min(3,len),pos);
      });
      assert.throws(save,{code:fault==='zero progress'?'EIO':'ENOSPC'});
      t.mock.restoreAll();
      assert.deepEqual(await readdir(root),exists?[filePath]:[]);
      if(exists) assert.equal(await readFile(path,'utf8'),'original');
      if(fault==='short write then ENOSPC') assert.equal(attempts,2);
    });
  }
}

test('atomic publication finishes repeated short writes before exposing bytes and retains executable mode',async t=>{
  const {path,save,root,filePath}=await fixture(t);
  const old=await stat(path);
  const write=fs.writeSync;
  let attempts=0;
  t.mock.method(fs,'writeSync',(fd,buf,start,len,pos)=>{
    attempts++;
    assert.equal(fs.readFileSync(path,'utf8'),'original');
    return write(fd,buf,start,Math.min(len,2),pos);
  });
  save();
  t.mock.restoreAll();
  assert.ok(attempts>1);
  assert.equal(await readFile(path,'utf8'),'新内容\nsecond line');
  assert.equal((await stat(path)).mode,old.mode);
  assert.notEqual((await stat(path)).ino,old.ino);
  assert.deepEqual(await readdir(root),[filePath]);
});

for(const race of ['replace','create','parent','edit','staging']) test('atomic publication detects '+race+' immediately before publication',async t=>{
  const {path,save,root,filePath}=await fixture(t,{exists:race!=='create'});
  const publish=_raw.publishAt;
  t.mock.method(_raw,'publishAt',(...args)=>{
    if(race==='parent') {
      fs.renameSync(root,root+'-old');
      t.after(()=>rm(root+'-old',{recursive:true,force:true}));
      fs.mkdirSync(root);
    }
    if(race==='replace') fs.renameSync(path,path+'.bak');
    if(race==='staging'){
      const staged=fs.readdirSync(root).find(name=>name!==filePath);
      fs.unlinkSync(join(root,staged));
      fs.writeFileSync(join(root,staged),'outsider');
    } else fs.writeFileSync(path,'competitor');
    return publish(...args);
  },{times:1});
  assert.throws(save,{code:'WORKSPACE_CHANGED'});
  assert.equal(await readFile(path,'utf8'),race==='staging'?'original':'competitor');
  if(race==='replace') assert.equal(await readFile(path+'.bak','utf8'),'original');
  if(race==='parent') assert.equal(await readFile(join(root+'-old',filePath),'utf8'),'original');
  if(race==='staging') {
    const staged=(await readdir(root)).find(name=>name!==filePath);
    assert.equal(await readFile(join(root,staged),'utf8'),'outsider');
  }
});

test('bound low-level replacement refuses omitted or stale versions, including partial previews',async t=>{
  const {root,path,filePath,target}=await fixture(t);
  for(const version of [undefined,null,'unrelated']) {
    assert.throws(()=>writeBoundWorkspaceFile(target,'wrong',version),{code:'WORKSPACE_CHANGED'});
    assert.equal(await readFile(path,'utf8'),'original');
  }
  await writeFile(path,'x'.repeat(18001));
  const partial=workspaceWriteTarget(root,filePath);
  const {fileVersion}=await readWorkspaceFile(root,filePath);
  assert.throws(()=>writeBoundWorkspaceFile(partial,'wrong',fileVersion),{code:'WORKSPACE_CHANGED'});
  assert.equal(await readFile(path,'utf8'),'x'.repeat(18001));
});

test('publication preserves file attributes held on the original descriptor',async t=>{
  const {path,root,filePath}=await fixture(t);
  if(process.platform!=='darwin') {
    const info=await stat(path);
    const {fileVersion}=await readWorkspaceFile(root,filePath);
    writeBoundWorkspaceFile(workspaceWriteTarget(root,filePath),'new',fileVersion);
    const next=await stat(path);
    assert.deepEqual([next.mode,next.uid,next.gid],[info.mode,info.uid,info.gid]);
    return;
  }
  const {execFileSync}=await import('node:child_process');
  const attr='com.example.attachment';
  execFileSync('/usr/bin/xattr',['-w',attr,'retained',path]);
  const {fileVersion}=await readWorkspaceFile(root,filePath);
  writeBoundWorkspaceFile(workspaceWriteTarget(root,filePath),'new',fileVersion);
  assert.equal(execFileSync('/usr/bin/xattr',['-p',attr,path],{encoding:'utf8'}).trim(),'retained');
});

for (const race of ['displaced writer','published replacement']) {
  test('publication retains both sides if a '+race+' changes while the directory syncs',async t=>{
    const {root,path,filePath,save}=await fixture(t);
    const sync=fs.fsyncSync;
    const writer=fs.openSync(path,'r+');
    t.after(()=>fs.closeSync(writer));
    t.mock.method(fs,'fsyncSync',fd=>{
      if(fs.fstatSync(fd).isDirectory()) {
        if(race==='displaced writer') fs.writeFileSync(writer,'concurrent edit');
        else {
          fs.unlinkSync(path);
          fs.writeFileSync(path,'unrelated');
        }
      }
      sync(fd);
    });
    assert.throws(save,{code:'FILE_OUTCOME_UNKNOWN'});
    const retained=(await readdir(root)).find(name=>name!==filePath);
    assert.ok(retained);
    assert.equal(await readFile(path,'utf8'),race==='displaced writer'?'新内容\nsecond line':'unrelated');
    assert.equal(await readFile(join(root,retained),'utf8'),race==='displaced writer'?'concurrent edit':'original');
  });
}

test('moving the approved subdirectory into a replacement root cannot transfer write authority',async t=>{
  const {root}=await fixture(t);
  const sub=join(root,'notes');
  fs.mkdirSync(sub);
  const path=join(sub,'item');
  await writeFile(path,'unchanged');
  const {fileVersion}=await readWorkspaceFile(root,'notes/item');
  const target=workspaceWriteTarget(root,'notes/item');
  const sync=fs.fsyncSync;
  t.mock.method(fs,'fsyncSync',fd=>{
    fs.renameSync(root,root+'-old');
    t.after(()=>rm(root+'-old',{recursive:true,force:true}));
    fs.mkdirSync(root);
    fs.renameSync(join(root+'-old','notes'),sub);
    sync(fd);
  },{times:1});
  assert.throws(()=>writeBoundWorkspaceFile(target,'wrong',fileVersion),{code:'WORKSPACE_CHANGED'});
  assert.equal(await readFile(path,'utf8'),'unchanged');
  assert.deepEqual(await readdir(sub),['item']);
});

for (const exists of [false,true]) test('a lost publication acknowledgement is not a definite failure, existing='+exists,async t=>{
  const {root,path,filePath,save}=await fixture(t,{exists});
  const publish=_raw.publishAt;
  t.mock.method(_raw,'publishAt',(...args)=>{
    publish(...args);
    throw Object.assign(new Error('lost acknowledgement'),{code:'EIO'});
  },{times:1});
  assert.throws(save,{code:'FILE_OUTCOME_UNKNOWN',published:true});
  assert.equal(await readFile(path,'utf8'),'新内容\nsecond line');
  const entries=(await readdir(root)).filter(name=>name!==filePath);
  assert.equal(entries.length,exists ? 1 : 0);
  if(exists) assert.equal(await readFile(join(root,entries[0]),'utf8'),'original');
});
