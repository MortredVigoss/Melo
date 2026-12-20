import test from 'node:test';import assert from 'node:assert/strict';import {mkdtemp,rm,writeFile,readFile,realpath} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {previewRestore,confirmRestore} from './restorePreview.js';import {snapshotBeforeWrite} from './backup.js';
import {createRequestContext} from '../runtime/requestContext.js';import {runWithRequestContext} from '../runtime/requestScope.js';
test('restore previews exact content, rejects stale state, and preserves reversible backup',async()=>{
 const dir=await realpath(await mkdtemp(join(tmpdir(),'melo-restore-preview-')));try{await runWithRequestContext(createRequestContext({home:join(dir,'home')}),async()=>{
 const file=join(dir,'document.txt');await writeFile(file,'before');const backup=await snapshotBeforeWrite(file);await writeFile(file,'after');
 const preview=await previewRestore(backup.operationId);assert.equal(preview.currentPreview,'after');assert.equal(preview.restoredPreview,'before');await writeFile(file,'newer');await assert.rejects(confirmRestore(preview.token),/修改/);assert.equal(await readFile(file,'utf8'),'newer');
 const next=await previewRestore(backup.operationId), restored=await confirmRestore(next.token);assert.equal(await readFile(file,'utf8'),'before');assert.ok(restored.safetyBackupId);await assert.rejects(confirmRestore(next.token),/过期/);
 });}finally{await rm(dir,{recursive:true,force:true});}
});

for(const change of ['source','manifest','target']) test('restoration preview binds '+change+' identity and content',async()=>{
  const dir=await realpath(await mkdtemp(join(tmpdir(),'melo-restore-proof-')));
  try {await runWithRequestContext(createRequestContext({home:join(dir,'home')}),async()=>{
    const file=join(dir,'a.txt'),other=join(dir,'b.txt');
    await writeFile(file,'past');
    const b=await snapshotBeforeWrite(file);
    await writeFile(file,'live');
    await writeFile(other,'live');
    const p=await previewRestore(b.operationId);
    if(change==='source') await writeFile(b.beforePath,'evil');
    if(change==='target') {
      const {rename}=await import('node:fs/promises');
      await rename(other,file);
    }
    if(change==='manifest') {
      const row=JSON.parse(await readFile(b.manifestPath,'utf8'));
      row.wasMissing=true;
      await writeFile(b.manifestPath,JSON.stringify(row));
    }
    await assert.rejects(confirmRestore(p.token));
    assert.equal(await readFile(file,'utf8'),'live');
    assert.equal(await readFile(b.beforePath,'utf8'),change==='source'?'evil':'past');
  });}finally{await rm(dir,{recursive:true,force:true});}
});

test('restore before publication leaves no false recovery lock, and an uncertain swap cannot be repeated',async t=>{
  const dir=await realpath(await mkdtemp(join(tmpdir(),'melo-preview-interrupt-')));
  try {await runWithRequestContext(createRequestContext({home:join(dir,'home')}),async()=>{
    const file=join(dir,'proof.txt');
    await writeFile(file,'past');
    const b=await snapshotBeforeWrite(file);
    await writeFile(file,'live');
    const {default:fs}=await import('node:fs');
    const { _raw }=await import('./dirfdOps.js');
    const before=await previewRestore(b.operationId);
    t.mock.method(_raw,'publishAt',()=>{throw Object.assign(new Error('storage full'),{code:'ENOSPC'});});
    await assert.rejects(confirmRestore(before.token),{code:'ENOSPC'});
    t.mock.restoreAll();
    assert.equal(await readFile(file,'utf8'),'live');
    const p=await previewRestore(b.operationId);
    const competing=await previewRestore(b.operationId);
    const target=fs.statSync(dir),sync=fs.fsyncSync;
    let publications=0;
    t.mock.method(fs,'fsyncSync',fd=>{
      const info=fs.fstatSync(fd);
      if (info.dev===target.dev && info.ino===target.ino) {
        publications++;
        throw Object.assign(new Error('fsync failure'),{code:'EIO'});
      }
      sync(fd);
    });
    const error=await confirmRestore(p.token).catch(e=>e);
    t.mock.restoreAll();
    assert.equal(error.code,'FILE_OUTCOME_UNKNOWN');
    assert.equal(error.published,true);
    assert.ok(!error.message.includes(dir),'the displayed recovery hint must not include an absolute path');
    assert.equal(publications,1);
    assert.equal(await readFile(file,'utf8'),'past');
    assert.equal(await readFile(error.recoveryPath,'utf8'),'live');
    await writeFile(file,'edited');
    await assert.rejects(confirmRestore(competing.token));
    await assert.rejects(previewRestore(b.operationId),{code:'FILE_OUTCOME_UNKNOWN'});
    const {restoreFromBackup}=await import('./backup.js');
    await assert.rejects(restoreFromBackup(b.operationId),{code:'FILE_OUTCOME_UNKNOWN'});
    assert.equal(await readFile(file,'utf8'),'edited');
    assert.equal(await readFile(b.beforePath,'utf8'),'past');
  });}finally{await rm(dir,{recursive:true,force:true});}
});
