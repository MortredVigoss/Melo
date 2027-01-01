// Bind the approval to the exact manifest, source and destination. No open
// descriptors survive a preview. A fresh directory walk rejects link swaps.
import fs from 'node:fs';
import { redactSecretsInText } from '../shared/secretRedaction.js';
import { serverText } from '../shared/serverText.js';
import { join, basename, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { C, openParentDirFd, _raw } from './dirfdOps.js';
import { copyFileMetadata, publishApprovedEntry, isPublicationStage } from './atomicPublication.js';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const stat = fd => fs.fstatSync(fd,{bigint:true});
const changed = () => Object.assign(new Error(serverText('restoreChanged',{},undefined,'zh')),
  {code:'RESTORE_CHANGED',statusCode:409});
export const restoreStamp = s => [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join('/');
const stamp = restoreStamp;
const marker = 'restore.pending.json';

export function readRestoreFile(path, {missing=false,limit=Infinity,record}={}) {
  const parent = openParentDirFd(dirname(path));
  let fd;
  try {
    const dir = stat(parent);
    const key = [path,String(dir.dev),String(dir.ino)];
    try { fd = _raw.openat(parent,basename(path),C.O_RDONLY | C.O_NONBLOCK | C.O_NOFOLLOW); }
    catch (error) {
      if (!missing || error.code!=='ENOENT') throw error;
      return {bytes:null,hash:null,version:JSON.stringify(key)};
    }
    const start = stat(fd);
    if (!start.isFile() || start.nlink!==1n || start.size>limit ||
        (record && (!Number.isSafeInteger(record.size) || BigInt(record.size)!==start.size))) throw changed();
    if (record?.metadataStamp && stamp(start)!==record.metadataStamp) throw changed();
    const bytes = fs.readFileSync(fd);
    const hash = digest(bytes);
    if (BigInt(bytes.length)!==start.size || stamp(stat(fd))!==stamp(start) ||
        (record && record.sha256!==hash)) throw changed();
    return {bytes,hash,version:JSON.stringify([...key,stamp(start),hash])};
  } finally {
    if (fd!=null) fs.closeSync(fd);
    fs.closeSync(parent);
  }
}

function readRecovery(directory,record) {
  try {
    const {bytes} = readRestoreFile(join(directory,marker),{missing:true,limit:65536});
    if (!bytes) return null;
    const {target,stage} = JSON.parse(bytes);
    const paths = Array.isArray(record.files) ? record.files.map(entry=>entry.originalPath) : [record.originalPath];
    if (typeof target!=='string' || !paths.includes(target)) return {};
    return {target,recoveryPath:isPublicationStage(stage) ? join(dirname(target),stage) : null};
  } catch {
    // A torn marker after a crash is still a reason to block a second swap.
    return {};
  }
}

export function readRestoreRecord(root, folder) {
  // The home itself can be an OS alias (/var on macOS). No symlinks are
  // permitted within it on the way to an operation or its saved content.
  const opDir = join(fs.realpathSync(dirname(root)),basename(root),folder);
  const {bytes,version} = readRestoreFile(join(opDir,'manifest.json'));
  const data = JSON.parse(bytes);
  const recovery = readRecovery(opDir,data);
  return {...data,opDir,restoreVersion:version,recovery};
}

function pending(record, published=null) {
  const {target,recoveryPath} = record.recovery || {};
  const names = [target,recoveryPath].filter(Boolean).map(path=>redactSecretsInText(basename(path)));
  const message = [serverText('restoreUnknown',{},undefined,'zh'),...names].join('\n');
  return Object.assign(new Error(message),{
    code:'FILE_OUTCOME_UNKNOWN',statusCode:409,published,target,recoveryPath,operationDir:record.opDir,
  });
}

export function checkRestoreRecord(record, expectedVersion=record.restoreVersion) {
  const recovery = readRecovery(record.opDir,record);
  if (recovery) throw pending({...record,recovery});
  if (record.restoreVersion!==expectedVersion ||
      readRestoreFile(join(record.opDir,'manifest.json')).version!==expectedVersion) throw changed();
}

function readLinkSource(path,entry) {
  const parent = openParentDirFd(dirname(path));
  let pin;
  try {
    const name = basename(path);
    pin = _raw.openIdentityAt(parent,name);
    const before = stat(pin);
    if (!before.isSymbolicLink() || before.nlink!==1n) throw changed();
    const symlinkTarget = _raw.readlinkat(parent,name);
    if (symlinkTarget!==entry.symlinkTarget || stamp(stat(pin))!==stamp(before)) throw changed();
    return {symlinkTarget,version:JSON.stringify([path,stamp(before),symlinkTarget])};
  } finally {
    if (pin!=null) fs.closeSync(pin);
    fs.closeSync(parent);
  }
}

export function readRestoreSource(directory,entry,name,limit=Infinity,{link=false}={}) {
  if (typeof name!=='string' || !name || basename(name)!==name || name==='.' || name==='..' || name.includes('\0')) throw changed();
  const path = join(directory,name);
  const read = link ? () => readLinkSource(path,entry) : () => {
    const snapshot = readRestoreFile(path,{record:entry,limit});
    if (entry.metadataStamp) snapshot.restoreMetadata = destination => {
      const parent = openParentDirFd(directory);
      let fd;
      try {
        fd = _raw.openat(parent,name,C.O_RDONLY | C.O_NONBLOCK | C.O_NOFOLLOW);
        if (stamp(stat(fd))!==entry.metadataStamp) throw changed();
        copyFileMetadata(fd,destination);
      } catch (cause) {
        throw Object.assign(new Error('Cannot restore original file metadata.', {cause}), {code:'RESTORE_METADATA_UNAVAILABLE'});
      } finally { if (fd!=null) fs.closeSync(fd); fs.closeSync(parent); }
    };
    return snapshot;
  };
  // Only a bounded desktop preview needs to keep a copy of the bytes.
  const initial = read();
  return {read,version:initial.version,...(Number.isFinite(limit) && {bytes:initial.bytes})};
}

export function requireRestoreVersion(actual,expected) {
  if (actual!==expected) throw changed();
}

// Sync an exclusive intent before exchange. Its presence after interruption
// blocks publication across process restarts and points to the displaced file.
// Failure before exchange releases the intent. Failure after it preserves it.
export function publishRestore({record,identity,source,assertActive,verifyOriginal}) {
  const final = source.read();
  requireRestoreVersion(final.version,source.version);
  const dir = openParentDirFd(record.opDir);
  let fd, intent, published=false, keep=false;
  const prepare = stage => {
    checkRestoreRecord(record);
    try { fd = _raw.openat(dir,marker,C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW,0o600); }
    catch (error) {
      if (error.code==='EEXIST') throw pending({...record,recovery:readRecovery(record.opDir,record)});
      throw error;
    }
    const target = identity.path;
    intent = {target,stage:identity.existed ? stage : null};
    fs.writeFileSync(fd,JSON.stringify(intent));
    fs.fsyncSync(fd);
    fs.fsyncSync(dir);
    // The stage may have taken time to write. Never purge a replaced source.
    requireRestoreVersion(source.read().version,source.version);
    requireRestoreVersion(readRestoreFile(join(record.opDir,'manifest.json')).version,record.restoreVersion);
  };
  try {
    publishApprovedEntry(identity,final,assertActive,verifyOriginal,prepare);
    published=true;
  } catch (error) {
    if (fd!=null && error.code==='FILE_OUTCOME_UNKNOWN') {
      keep=true;
      throw pending({...record,recovery:{target:intent.target,
        recoveryPath:intent.stage ? join(identity.parent,intent.stage) : null}},true);
    }
    throw error;
  } finally {
    try {
      if (fd!=null && !keep) {
        try { _raw.discardAt(dir,marker,fd,stat(fd).ctimeNs); }
        catch { throw pending({...record,recovery:readRecovery(record.opDir,record)},published); }
      }
    } finally {
      if (fd!=null) fs.closeSync(fd);
      fs.closeSync(dir);
    }
  }
}
