// Publish one complete file. Creation is always exclusive. For replacement,
// keep the previous file in the staging slot until verification and fsync.
import fs from 'node:fs';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { C, openParentDirFd, _raw } from './dirfdOps.js';

// Staged and recovery files must not become the automatically selected
// workspace file, including after an interrupted write.
export const isPublicationStage = name => /^\.melo-publish-[0-9a-f-]{36}\.tmp$/.test(name);

const stat = fd => fs.fstatSync(fd,{bigint:true});
const same = (a,b) => a.dev === b.dev && a.ino === b.ino;
const unchanged = (a,b) => same(a,b) && a.size === b.size && a.mtimeNs === b.mtimeNs;
const stale = () => Object.assign(new Error('File changed before publication.'),{code:'ESTALE'});

export function publicationUnknown(cause, recoveryPath, target) {
  const hint = recoveryPath ? ' 旧文件或冲突文件可能保留在同目录的 '+basename(recoveryPath)+'。' : '';
  return Object.assign(new Error('文件发布结果待核对，请检查目标文件，勿重复写入。'+hint,{cause}),
    {code:'FILE_OUTCOME_UNKNOWN',statusCode:409,published:true,target,recoveryPath});
}

function assertParent(parent,path) {
  const current = openParentDirFd(path);
  try {
    if (!same(stat(parent),stat(current))) throw stale();
  } finally { fs.closeSync(current); }
}

function inspectEntry(parent,name) {
  const current = _raw.openIdentityAt(parent,name);
  try { return stat(current); } finally { fs.closeSync(current); }
}

function stageBytes(fd,bytes,previous,original) {
  let offset = 0;
  while (offset < bytes.length) {
    const count = fs.writeSync(fd,bytes,offset,bytes.length-offset,offset);
    if (count <= 0) throw Object.assign(new Error('File write made no progress.'),{code:'EIO'});
    offset += count;
  }
  if (previous) {
    const created = stat(fd);
    if (created.uid !== previous.uid || created.gid !== previous.gid) {
      fs.fchownSync(fd,Number(previous.uid),Number(previous.gid));
    }
    fs.fchmodSync(fd,Number(previous.mode & 0o777n));
    _raw.copyMetadata(original,fd);
  }
  fs.fsyncSync(fd);
  const info = stat(fd);
  if (info.size !== BigInt(bytes.length) || info.nlink !== 1n) throw stale();
  // Even a same-size mutation to the staging file cannot become reviewed text.
  const check = Buffer.allocUnsafe(Math.min(65536,bytes.length));
  for (let pos=0;pos<bytes.length;) {
    const n = fs.readSync(fd,check,0,Math.min(check.length,bytes.length-pos),pos);
    if (!n || !check.subarray(0,n).equals(bytes.subarray(pos,pos+n))) throw stale();
    pos+=n;
  }
  return info;
}

function discardStaged(parent,stage,fd,info) {
  if (info.isSymbolicLink()) _raw.discardAt(parent,stage,fd,info.ctimeNs,true);
  else _raw.discardAt(parent,stage,fd,info.ctimeNs);
}

export function publishFile({parentPath,leaf,bytes,symlinkTarget,expected,checkParent,assertActive,verifyOriginal,beforePublish}) {
  const link = symlinkTarget !== undefined;
  if (link && (bytes!==undefined || typeof symlinkTarget!=='string' || !symlinkTarget || symlinkTarget.includes('\0'))) throw stale();
  if (!leaf || leaf.includes('/') || leaf.includes('\0') || ['.','..'].includes(leaf) ||
      (!link && !Buffer.isBuffer(bytes)) || typeof checkParent !== 'function') throw stale();
  const parent = openParentDirFd(parentPath);
  const stage = '.melo-publish-'+randomUUID()+'.tmp';
  let original, staged, published=false;
  try {
    assertActive?.();
    checkParent(parent);
    // Permission to rename in the containing directory is not permission
    // to write a read-only file. Keep the original writable fd through swap.
    try {
      // Only a link restore may replace a link. Never open its referent.
      original = link && expected?.isSymbolicLink() ? _raw.openIdentityAt(parent,leaf) :
        _raw.openat(parent,leaf,C.O_RDWR | C.O_NONBLOCK | C.O_NOFOLLOW);
    } catch (error) {
      if (expected || error.code !== 'ENOENT') throw error;
    }
    const previous = original == null ? null : stat(original);
    if (previous ? !expected || !(previous.isFile() || (link && previous.isSymbolicLink())) || previous.nlink !== 1n ||
        !unchanged(previous,expected) || previous.ctimeNs !== expected.ctimeNs : expected !== null) throw stale();
    verifyOriginal?.(original);
    let prepared;
    if (link) {
      _raw.symlinkat(symlinkTarget,parent,stage);
      const pin = _raw.openIdentityAt(parent,stage);
      try {
        prepared = stat(pin);
        if (!prepared.isSymbolicLink() || prepared.nlink!==1n || _raw.readlinkat(parent,stage)!==symlinkTarget) throw stale();
        staged = pin;
      } finally {
        if (staged==null) fs.closeSync(pin);
      }
    } else {
      staged = _raw.openat(parent,stage,C.O_RDWR | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW,0o600);
      prepared = stageBytes(staged,bytes,previous,original);
    }
    assertParent(parent,parentPath);
    checkParent(parent);
    assertActive?.();
    if (beforePublish) {
      beforePublish(stage);
      assertParent(parent,parentPath);
      checkParent(parent);
      assertActive?.();
    }
    try {
      _raw.publishAt(parent,parentPath,stage,staged,prepared.ctimeNs,leaf,original ?? -1,previous?.ctimeNs ?? 0n);
      published=true;
    } catch (error) {
      // A rename can take effect before its acknowledgement is lost. Never
      // discard the displaced original or advise another write in that case.
      try { published = same(inspectEntry(parent,leaf),prepared); } catch {}
      if (!published && previous) {
        try { published = same(inspectEntry(parent,stage),previous); } catch {}
      }
      throw error;
    }
    assertParent(parent,parentPath);
    const displaced=previous && inspectEntry(parent,stage);
    if (previous && !unchanged(displaced,previous)) throw stale();
    fs.fsyncSync(parent);
    // Another writer can still hold the old inode while fsync blocks.
    // Keep their edits recoverable, and do not acknowledge a replaced leaf.
    assertParent(parent,parentPath);
    const current=inspectEntry(parent,leaf);
    if (!unchanged(current,prepared) || current.nlink !== 1n) throw stale();
    if (previous) discardStaged(parent,stage,original,displaced);
    return current;
  } catch (error) {
    if (published) {
      // A late filesystem error is not a refusal. Preserve the displaced
      // version and prevent automatic retries if the outcome is uncertain.
      throw publicationUnknown(error,expected ? join(parentPath,stage) : undefined,join(parentPath,leaf));
    }
    if (staged != null) {
      try { discardStaged(parent,stage,staged,stat(staged)); }
      catch (cleanup) {
        if (!['ESTALE','ENOENT'].includes(cleanup.code)) throw new AggregateError([error,cleanup],'Staging cleanup failed');
      }
    }
    throw error;
  } finally {
    for (const fd of [original,staged,parent]) if (fd != null) {
      try { fs.closeSync(fd); } catch { /* Already fsynced. Never retry close on a reused descriptor. */ }
    }
  }
}

// Tools and restore paths hold their pre-approval identity through the final
// check. The workspace uses persisted version bindings instead of a live lease.
export function publishApprovedFile(identity,bytes,assertActive,verifyOriginal,beforePublish) {
  return publishApprovedEntry(identity,{bytes},assertActive,verifyOriginal,beforePublish);
}

export function publishApprovedEntry(identity,{bytes,symlinkTarget},assertActive,verifyOriginal,beforePublish) {
  return publishFile({
    parentPath:identity.parent,leaf:identity.leaf,bytes,symlinkTarget,
    expected:identity.original,checkParent:identity.assertEntry,
    assertActive,verifyOriginal,beforePublish,
  });
}
