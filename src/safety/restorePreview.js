import { realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { getMeloHome } from '../config.js';
import { createRequestContext } from '../runtime/requestContext.js';
import { currentRequestContext, runWithRequestContext } from '../runtime/requestScope.js';
import { listBackups, restoreFromBackup, snapshotBeforeWrite } from './backup.js';
import { isHardBlockedWrite } from './sensitivePaths.js';
import { checkRestoreRecord, readRestoreFile, readRestoreSource, requireRestoreVersion } from './restoreIntegrity.js';

const previews = new Map();
const limit = 10 * 1024 * 1024;
const currentFile = path => readRestoreFile(path,{missing:true,limit});

export async function previewRestore(operationId) {
  const home = getMeloHome();
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(operationId || '')) throw new Error('无效备份。');
  const backup = (await listBackups()).find(b => b.operationId === operationId);
  if (!backup) throw new Error('备份不存在。');
  const target = await realpath(backup.originalPath).catch(error => { if(error.code==='ENOENT') return backup.originalPath; throw error; });
  if (target !== backup.originalPath || isHardBlockedWrite(target)) throw new Error('恢复目标路径变化或不可写。');
  checkRestoreRecord(backup);
  const {bytes:current,version:currentVersion,hash:currentHash} = currentFile(target);
  const source = backup.wasMissing ? null : readRestoreSource(join(backup.opDir,'before'),backup,basename(target),limit);
  const before = source?.bytes;
  const token = randomUUID();
  const preview = {token,home,operationId,path:target,currentHash,currentVersion,sourceVersion:source?.version,
    record:backup,recordVersion:backup.restoreVersion,expiresAt:Date.now()+300000};
  for (const [key,value] of previews) if(value.expiresAt < Date.now()) previews.delete(key);
  if(previews.size >= 100) previews.delete(previews.keys().next().value);
  previews.set(token,preview);
  return { token, path:target, action:before ? '恢复备份内容' : '移除本次新建文件', currentBytes:current?.length || 0, restoredBytes:before?.length || 0, currentPreview:current?.toString('utf8').slice(0,3000) || '', restoredPreview:before?.toString('utf8').slice(0,3000) || '', truncated:(current?.length || 0)>3000 || (before?.length || 0)>3000 };
}
export async function confirmRestore(token) {
  if (!currentRequestContext()) return runWithRequestContext(createRequestContext(),()=>confirmRestore(token));
  const home = getMeloHome();
  const p=previews.get(token);
  if(!p || p.home!==home || p.expiresAt<Date.now() || p.busy) throw new Error('预览已过期或正在恢复，请重新预览。');
  p.busy=true;
  try {
    checkRestoreRecord(p.record);
    if (!p.record.wasMissing) {
      const source=readRestoreSource(join(p.record.opDir,'before'),p.record,basename(p.path),limit);
      requireRestoreVersion(source.version,p.sourceVersion);
    }
    const {bytes,version}=currentFile(p.path);
    requireRestoreVersion(version,p.currentVersion);
    const safetyCopy=await snapshotBeforeWrite(p.path,{requestedBy:'user',reason:'恢复前的安全备份',preReadContent:bytes});
    const result=await restoreFromBackup(p.operationId,{purgeAfterRestore:false,expectedCurrentHash:p.currentHash,preview:p});
    return {...result,safetyBackupId:safetyCopy.operationId};
  } finally { previews.delete(token); }
}
