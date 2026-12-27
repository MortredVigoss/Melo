// One permission, backup, publication and independent verification boundary
// for both file_edit and file_write. A version describes bytes, never authority.
import fs from 'node:fs';
import { isUtf8, constants as bufferLimits } from 'node:buffer';
import { createHash } from 'node:crypto';
import { basename, isAbsolute, resolve } from 'node:path';
import { FileIdentityOwner, atomicOpenLeaf, C } from './dirfdOps.js';
import { commitOperation, precheckHardBlockedWrite, requestEdit, requestWrite, OP_KIND } from './fileSafetyGate.js';
import { recordAfterDiff, snapshotBeforeWrite } from './backup.js';
import { redactSecretsInText } from '../tools/secretRedaction.js';
import { assertPublicationCurrent, isPublicationStage, publicationUnknown, publishApprovedFile } from './atomicPublication.js';

export const fileStamp = stat => [stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export const fileVersion = (path,stat,bytes) => createHash('sha256')
  .update(JSON.stringify([path,fileStamp(stat)])).update(bytes).digest('hex');
export const textBytes = bytes => isUtf8(bytes) && !bytes.includes(0);
export const validText = text => typeof text==='string' && !text.includes('\0') && text.isWellFormed();

export function describeText(text) {
  const crlf = text.includes('\r\n'), lf = /(?<!\r)\n/.test(text), cr = /\r(?!\n)/.test(text);
  const lineEnding = Number(crlf)+Number(lf)+Number(cr)>1 ? 'mixed' : crlf ? 'CRLF' : lf ? 'LF' : cr ? 'CR' : 'none';
  const endsWithNewline = /[\n\r]$/.test(text);
  const lines = text ? text.split(/\r\n|\r|\n/) : [];
  if (endsWithNewline) lines.pop();
  return {lines,lineEnding,endsWithNewline};
}

export function refused(error,output,meta={}) {
  return {ok:false,error,output,meta:{...meta,executionStarted:false,verified:false}};
}
const stale = () => refused('STALE_CONTENT','The file changed. Stop and review the current version. Do not overwrite it.');

async function readSnapshot(identity) {
  const opened = await atomicOpenLeaf(identity.parent,identity.leaf,C.O_RDONLY | C.O_NONBLOCK,0o644,identity);
  try {
    const fd=opened.leafFd;
    const before=fs.fstatSync(fd,{bigint:true});
    if (fileStamp(before)!==fileStamp(identity.original)) return null;
    const bytes=Buffer.allocUnsafe(Number(before.size));
    let offset=0;
    while (offset<bytes.length) {
      const n=fs.readSync(fd,bytes,offset,bytes.length-offset,offset);
      if (!n) return null;
      offset+=n;
    }
    return fileStamp(fs.fstatSync(fd,{bigint:true}))===fileStamp(before) ? bytes : null;
  } finally { opened.closeLeaf(); }
}

function publicationFailure(error,backupOperationId) {
  if(error.code==='FILE_OUTCOME_UNKNOWN') {
    const name=basename(error.recoveryPath || '');
    const recoveryPath=isPublicationStage(name)?name:undefined;
    return {ok:false,error:error.code,output:[error.code,'Review the file before any further write. Do not retry.',
      'operationId='+backupOperationId,recoveryPath].filter(Boolean).join(' '),
      meta:{code:error.code,outcome:'uncertain',executionStarted:true,published:true,verified:false,
        operationId:backupOperationId,backupOperationId,recoveryPath}};
  }
  const raceKind=error.raceKind || (error.code==='EEXIST'?'create-eexist':error.code==='ENOTDIR'?'parent-swap':undefined);
  if(raceKind==='create-eexist'||error.code==='ESTALE')return refused('STALE_CONTENT',error.message,{backupOperationId,raceKind});
  const code=(raceKind || error.code==='FILE_SAFETY_DENIED') ? 'COMMIT_FAILED' : error.code || 'COMMIT_FAILED';
  return refused(code,error.message,{backupOperationId,raceKind});
}

// Only the caller's own submitted text can be echoed. Readback proves
// equality of the whole file; write permission does not grant read access
// to the old contents, unrelated lines, or a symlink's resolved target.
// The full hash and version stay in the host receipt, outside the prompt.
function readbackSummary(path,edit,submitted,applied,bytes,lines) {
  const quote=(value,limit)=>{
    if (typeof value!=='string' || value.length>limit || redactSecretsInText(value)!==value) return '';
    const quoted=JSON.stringify(value);
    return Buffer.byteLength(quoted)<=limit ? quoted : '';
  };
  const label=quote(basename(path),64);
  const text=submitted===applied ? quote(submitted,128) : '';
  const proof='Reopened '+(label||'file')+' and verified exact byte match ('+
    bytes+' B, '+lines+(lines===1?' line).':' lines).');
  return text ? proof+(edit?' Replacement: ':' Text: ')+text : proof;
}

/** prepare runs on the exact pre-approval snapshot and returns an edit
 * description or a refusal. No source changes precede the single publish. */
export async function fileTransaction(args,context,{edit=false,prepare,afterApproval}) {
  const {workspacePath,signal,chatId,sseEmitter}=context;
  const {path,expected_version:expected}=args;
  if (!path || typeof path!=='string' || path.includes('\0')) return refused('INVALID_PATH','Expected a file path.');
  const lexicalPath=isAbsolute(path)?path:resolve(workspacePath,path);
  const owner=new FileIdentityOwner();
  let backupOperationId, publishedTarget;
  try {
    const check=await precheckHardBlockedWrite(lexicalPath);
    if (check.blocked) return refused('DENIED',check.denyReason,{denied:true,category:check.category});
    const {realPath}=check;
    const isCreate=!check.exists;
    if (isCreate && edit) return refused('NOT_FOUND','The file does not exist.');
    let identity;
    try { identity=owner.capture(realPath); }
    catch(error) {
      if(error.code==='ENOENT')return refused('PARENT_NOT_FOUND','Create the missing parent directory first.');
      if(['ENOTDIR','ELOOP'].includes(error.code))return refused('PARENT_NOT_DIR','A regular parent directory is required.');
      throw error;
    }
    if (identity.existed===isCreate || (expected!=null && (expected==='missing')!==isCreate)) return stale();
    if (identity.original?.size>BigInt(bufferLimits.MAX_STRING_LENGTH))
      return refused('FILE_TOO_LARGE','This file exceeds the maximum supported text length.');
    if (identity.existed && !identity.original.isFile()) return refused(identity.original.isDirectory()?'TARGET_IS_DIR':'NOT_FILE','Expected a regular file.');
    if (identity.original?.nlink>1n) return refused('MULTIPLE_LINKS','A replacement would split hard links. Choose an unlinked copy.');
    const original=isCreate?Buffer.alloc(0):await readSnapshot(identity);
    if (!original) return stale();
    if (!textBytes(original)) return refused('INVALID_CONTENT','Cannot safely edit non-UTF-8 or binary content.');
    const version=isCreate?'missing':fileVersion(realPath,identity.original,original);
    if (expected!=null && expected!==version) return stale();
    const text=original.toString('utf8');
    const plan=prepare(text,isCreate);
    if(plan.ok===false)return plan;
    const {content,reason,diffPreview}=plan;
    if(!validText(content))return refused('INVALID_CONTENT','Valid UTF-8 text is required.');
    const bytes=Buffer.from(content);
    const {lines,lineEnding,endsWithNewline}=describeText(content);
    const gate={path:lexicalPath,chatId,sseEmitter,signal,workspacePath,baseDir:workspacePath,diffPreview};
    let approval;
    try {
      approval=edit
        ?await requestEdit({...gate,oldString:plan.before,newString:plan.after})
        :await requestWrite({...gate,isCreate,contentSize:content.length,contentPreview:isCreate?content:null,
          oldHash:isCreate?null:hash(original),newHash:hash(bytes),diffHidden:plan.diffHidden});
    } catch (error) {
      const code=error.code==='FILE_SAFETY_DENIED'?'DENIED':error.code==='PERMISSION_NO_SURFACE'?error.code:'GATE_ERROR';
      return refused(code,error.message,{denied:code!=='GATE_ERROR'});
    }
    context.onExecutionState?.('running');
    const committed=await commitOperation(approval.operationToken,{
      identityOwner:owner,expectedKinds:edit?[OP_KIND.EDIT]:[OP_KIND.WRITE_NEW,OP_KIND.WRITE_OVERWRITE],
    });
    if(committed.resolvedTarget!==realPath)return stale();
    if(afterApproval)await afterApproval({realPath,isCreate,lexicalPath});
    committed.assertActive();
    identity.assertCurrent();
    if(!isCreate && !(await readSnapshot(identity))?.equals(original)) return stale();
    committed.assertActive();
    const snap=await snapshotBeforeWrite(realPath,{chatId,requestedBy:edit?'file_edit':'file_write',
      reason,lexicalPath,preReadContent:isCreate?null:original});
    backupOperationId=snap.operationId;
    // The confirmation and backup both yield. Check the lexical binding
    // again before synchronously publishing at the pinned real location.
    const fresh=await precheckHardBlockedWrite(lexicalPath);
    if(fresh.blocked || fresh.realPath!==realPath || fresh.exists===isCreate)return stale();
    const {current,sha256}=publishApprovedFile(identity,bytes,committed.assertActive);
    publishedTarget=realPath;

    const nextVersion=fileVersion(realPath,current,bytes);
    const before=plan.before??text,after=plan.after??content;
    const verification={method:'readback',sha256,bytes:bytes.length};
    const output=readbackSummary(path,edit,edit?args.new_string:args.content,after,bytes.length,lines.length);
    if(diffPreview)await recordAfterDiff(backupOperationId,diffPreview).catch(()=>{});
    assertPublicationCurrent(identity,lexicalPath,current,committed.assertActive);
    return {ok:true,output,
      meta:{...plan.details,path:realPath,lexicalPath,backupOperationId,wasCreate:isCreate,
        lines:lines.length,bytes:bytes.length,lineEnding,endsWithNewline,executionStarted:true,verified:true,readBack:true,
        verification,fileVersion:nextVersion,fileStamp:fileStamp(current),
        change:{kind:edit?'replacement':isCreate?'created':'overwrite',path:realPath,
          before:before.slice(0,8000),after:after.slice(0,8000),truncated:before.length>8000||after.length>8000}}};
  } catch(error) {
    // A late change or cancellation cannot turn a completed rename into
    // an unstarted operation, or authorize replay of the write.
    return publicationFailure(publishedTarget ? publicationUnknown(error,undefined,publishedTarget) : error,backupOperationId);
  } finally { owner.close(); }
}
