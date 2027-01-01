// Publish one complete file. Creation is always exclusive. For replacement,
// keep the previous file in the staging slot until verification and fsync.
import fs from 'node:fs';
import { basename, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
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

export function copyFileMetadata(original,fd,previous=stat(original),preserveMode=true) {
  if (!previous.isFile() || previous.nlink !== 1n || (preserveMode && (previous.mode & 0o7000n))) {
    throw Object.assign(new Error('Unsupported file metadata.'),{code:'DELETE_UNSUPPORTED_METADATA'});
  }
  const created = stat(fd);
  if (created.uid !== previous.uid || created.gid !== previous.gid) {
    fs.fchownSync(fd,Number(previous.uid),Number(previous.gid));
  }
  fs.fchmodSync(fd,Number(previous.mode & 0o777n));
  _raw.copyMetadata(original,fd);
  const saved = stat(fd);
  if (saved.uid !== previous.uid || saved.gid !== previous.gid ||
      (saved.mode & 0o7777n) !== (previous.mode & 0o777n) || stat(original).ctimeNs !== previous.ctimeNs) throw stale();
}

function stageBytes(fd,bytes,previous,original,restoreMetadata) {
  let offset = 0;
  while (offset < bytes.length) {
    const count = fs.writeSync(fd,bytes,offset,bytes.length-offset,offset);
    if (count <= 0) throw Object.assign(new Error('File write made no progress.'),{code:'EIO'});
    offset += count;
  }
  // Overwriting a different file keeps the current target's access policy.
  if (previous) copyFileMetadata(original,fd,previous,false);
  else restoreMetadata?.(fd);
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

// Reopen the actual directory entry after publication. The staged descriptor
// alone could still point at our bytes after a concurrent replacement.
function verifyPublished(parent,leaf,bytes,expected) {
  const fd = _raw.openat(parent,leaf,C.O_RDONLY | C.O_NONBLOCK | C.O_NOFOLLOW);
  try {
    const before = stat(fd);
    if (!unchanged(before,expected) || before.nlink !== 1n) throw stale();
    const block = Buffer.allocUnsafe(Math.min(65536,bytes.length));
    const hash = createHash('sha256');
    for (let offset=0;offset<bytes.length;) {
      const n = fs.readSync(fd,block,0,Math.min(block.length,bytes.length-offset),offset);
      if (!n || !block.subarray(0,n).equals(bytes.subarray(offset,offset+n))) throw stale();
      hash.update(block.subarray(0,n));
      offset += n;
    }
    const current = inspectEntry(parent,leaf);
    if (!unchanged(current,before) || current.ctimeNs!==before.ctimeNs) throw stale();
    return {current,sha256:hash.digest('hex')};
  } finally { fs.closeSync(fd); }
}

// Saving the backup diff can yield after readback. Before exposing any
// verified result, check both the requested path and the exact reopened
// version. This is an identity check, not a second content read.
export function assertPublicationCurrent(identity,lexicalPath,current,assertActive) {
  assertActive();
  if (fs.realpathSync.native(lexicalPath)!==identity.path) throw stale();
  const parent=openParentDirFd(identity.parent);
  try {
    identity.assertParent(parent);
    const entry=inspectEntry(parent,identity.leaf);
    if (!unchanged(entry,current) || entry.ctimeNs!==current.ctimeNs || entry.nlink!==1n) throw stale();
    assertActive();
  } finally { fs.closeSync(parent); }
}

function publish({parentPath,leaf,bytes,symlinkTarget,restoreMetadata,expected,checkParent,assertActive,verifyOriginal,beforePublish}) {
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
      prepared = stageBytes(staged,bytes,previous,original,restoreMetadata);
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
      let rejectedBeforeSwap = false;
      try {
        const current = inspectEntry(parent,leaf);
        published = same(current,prepared);
        // Native validation also rejects a swapped-out stage. An untouched
        // original proves that losing that stage was not a successful swap.
        rejectedBeforeSwap = error.code === 'ESTALE' && previous && unchanged(current,previous) &&
          current.ctimeNs === previous.ctimeNs && current.nlink === 1n;
      } catch {}
      if (!published && !rejectedBeforeSwap) {
        // A replacement at the final path could already have displaced
        // our successful create. Without our own staging entry there is
        // no longer proof that publication did not happen.
        try { published = !same(inspectEntry(parent,stage),prepared); }
        catch { published = true; }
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
    let verified;
    if (link) {
      const current = inspectEntry(parent,leaf);
      if (!unchanged(current,prepared) || current.nlink !== 1n ||
          _raw.readlinkat(parent,leaf)!==symlinkTarget || !same(inspectEntry(parent,leaf),current)) throw stale();
      verified = {current};
    } else verified=verifyPublished(parent,leaf,bytes,prepared);
    assertParent(parent,parentPath);
    if (previous) discardStaged(parent,stage,original,displaced);
    return verified;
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

// The desktop workspace consumes the stat. File tools also retain the
// post-publication hash for their own readback receipt.
export function publishFile(options) {
  return publish(options).current;
}

export function publishApprovedFile(identity,bytes,assertActive,verifyOriginal,beforePublish) {
  return publish({parentPath:identity.parent,leaf:identity.leaf,bytes,expected:identity.original,
    checkParent:identity.assertEntry,assertActive,verifyOriginal,beforePublish});
}

export function publishApprovedEntry(identity,{bytes,symlinkTarget,restoreMetadata},assertActive,verifyOriginal,beforePublish) {
  return publishFile({parentPath:identity.parent,leaf:identity.leaf,bytes,symlinkTarget,restoreMetadata,
    expected:identity.original,checkParent:identity.assertEntry,assertActive,verifyOriginal,beforePublish});
}
