import { createRequire, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import fs from 'node:fs';
import io from 'node:fs/promises';
import { mismatch } from './harness.js';

// This module runs in the disposable CLI process. Inject disk exhaustion at
// the file writer only. The manifest and approval journals remain writable.
async function withoutSpace(path, work) {
  const open = io.open, write = fs.writeSync;
  const fail = () => { throw Object.assign(new Error('Synthetic full disk'),{code:'ENOSPC'}); };
  try {
    io.open = async (name,flags,...rest) => {
      const handle = await open(name,flags,...rest);
      if (name===path && typeof flags==='number' && (flags & fs.constants.O_TRUNC)) handle.writeFile = fail;
      return handle;
    };
    fs.writeSync = (fd,bytes,...rest) => {
      if (Buffer.isBuffer(bytes) && bytes.equals(Buffer.from('after'))) fail();
      return write(fd,bytes,...rest);
    };
    syncBuiltinESMExports();
    return await work();
  } finally {
    io.open=open;
    fs.writeSync=write;
    syncBuiltinESMExports();
  }
}

export async function checkFiles(run,temporary) {
  const require = createRequire(join(process.cwd(),'scripts/contracts/files.js'));
  const {createRequestContext}=require('../../src/runtime/requestContext.js');
  const {runWithRequestContext}=require('../../src/runtime/requestScope.js');
  const {updateStateAtomically}=require('../../src/state/stateStore.js');
  const {createApproval,executeApproval}=require('../../src/services/approval/approvalMutations.js');
  const {readWorkspaceFile}=require('../../src/services/workspace/workspaceFiles.js');
  const {snapshotBeforeWrite}=require('../../src/safety/backup.js');
  const {previewRestore,confirmRestore}=require('../../src/safety/restorePreview.js');

  async function fixture(id,work) {
    if (!run.selected(id)) return;
    const dir = await io.mkdtemp(join(temporary,'files-'));
    const home=join(dir,'state'), ws=join(dir,'workspace');
    await io.mkdir(home);
    await io.mkdir(ws);
    const ctx=createRequestContext({home,env:{MELO_MEMORY_RUNTIME:'0'}});
    await runWithRequestContext(ctx,async()=>{
      await updateStateAtomically(state=>{
        state.projects=[{id:'project',name:'Project',workspacePath:ws}];
        state.artifacts=[{id:'sample',projectId:'project',title:'example',content:'after'}];
        state.approvals=[];
      },{home});
      const {expected,actual}=await work(ws);
      run.record(id,mismatch('bytes-and-outcome',expected,actual),'files',{observed:actual});
    });
  }

  for (const kind of ['file-save','artifact-apply']) {
    for (const variant of ['edit','create','changed-before','raced-after','raced-create','replaced-inode','no-version','binary','disk-full']) {
      await fixture(kind+'.'+variant,async ws=>{
        const file='data.txt',path=join(ws,file);
        const creating=variant.endsWith('create');
        const allowed=['edit','create'].includes(variant);
        const first=variant==='binary'?Buffer.from([0,255,12]):Buffer.from('first');
        const changed=variant==='changed-before'||variant.startsWith('raced-');
        if (!creating) await io.writeFile(path,first);
        const {fileVersion}=creating?{}:await readWorkspaceFile(ws,file);
        const payload={filePath:file,artifactId:'sample',content:'after',...(variant==='no-version'?{}:{fileVersion})};
        if (variant==='changed-before') await io.writeFile(path,'other');
        let done=false, id, code;
        try {
          const reply=await createApproval({kind,payload,projectId:'project'});
          id=reply.approvals[0].id;
          if (variant.startsWith('raced-')) await io.writeFile(path,'other');
          if (variant==='replaced-inode') {
            const other=join(ws,'replacement.txt');
            await io.writeFile(other,first);
            await io.rename(other,path);
          }
          if (variant==='disk-full') await withoutSpace(path,()=>executeApproval(id));
          else await executeApproval(id);
          done=true;
        } catch (error) { code=error.code || error.name; }
        const target=allowed ? Buffer.from('after') : changed ? Buffer.from('other') : first;
        const bytes=(await io.readFile(path)).toString('hex');
        let replay=false;
        if (done) {
          await io.writeFile(path,'newer');
          const reply=await executeApproval(id);
          replay=reply.replayed===true && await io.readFile(path,'utf8')==='newer';
        }
        return {expected:{done:allowed,bytes:target.toString('hex'),replay:allowed,
          code:allowed?null:variant==='disk-full'?'ENOSPC':'WORKSPACE_CHANGED'},
          actual:{done,bytes,replay,code:code??null}};
      });
    }
  }
  for (const variant of ['valid','source-same-length','replaced-source-inode','replaced-target-inode','changed-manifest']) {
    await fixture('restore.'+variant,async ws=>{
      const file=join(ws,'data.txt'),other=join(ws,'replacement.txt');
      await io.writeFile(file,'saved');
      const snapshot=await snapshotBeforeWrite(file);
      await io.writeFile(file,'later');
      const preview=await previewRestore(snapshot.operationId);
      if (variant==='source-same-length') await io.writeFile(snapshot.beforePath,'other');
      if (variant==='replaced-source-inode') {
        await io.writeFile(other,'saved'); await io.rename(other,snapshot.beforePath);
      }
      if (variant==='replaced-target-inode') {
        await io.writeFile(other,'later'); await io.rename(other,file);
      }
      if (variant==='changed-manifest') {
        const record=JSON.parse(await io.readFile(snapshot.manifestPath,'utf8'));
        await io.writeFile(snapshot.manifestPath,JSON.stringify({...record,reason:'modified'}));
      }
      let code=null;
      try { await confirmRestore(preview.token); } catch(error) { code=error.code||error.name; }
      return {expected:variant==='valid'?{bytes:'saved',code:null}:{bytes:'later',code:'RESTORE_CHANGED'},
        actual:{bytes:await io.readFile(file,'utf8'),code}};
    });
  }
}
