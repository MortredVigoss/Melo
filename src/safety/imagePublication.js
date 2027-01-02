// Binds a destination before the producer can charge and holds the lease
// until atomic publication. Generated names and direct engine helpers are
// create-only. Only the tool can offer an explicit, reviewed replacement.
import { closeSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { FileIdentityOwner, openParentDirFd, _raw } from './dirfdOps.js';
import { publishApprovedFile } from './atomicPublication.js';
import { precheckHardBlockedWrite, requestWrite, commitOperation, OP_KIND } from './fileSafetyGate.js';
import { readRestoreFile, requireRestoreVersion } from './restoreIntegrity.js';
import { isHardBlockedWrite } from './sensitivePaths.js';
import { currentRequestContext, runWithRequestContext } from '../runtime/requestScope.js';
import { ownedWorkspaceSafety } from '../services/workspace/toolWorkspace.js';
import { createRequestContext } from '../runtime/requestContext.js';
import { snapshotBeforeWrite } from './backup.js';

const denied = () => Object.assign(new Error('Image output needs a new, safe file or approval for this exact version.'),
  {code:'FILE_SAFETY_DENIED',denied:true});

// Direct model and edit routes can bypass the tool executor. Reuse its
// ownership proof without granting access to a caller-selected home path.
async function inWorkspace(path,work) {
  const current=currentRequestContext() ?? createRequestContext({workspacePath:path});
  if (!path || !current.home) return runWithRequestContext(current,work);
  const ownedWorkspace=await ownedWorkspaceSafety(current,path);
  return runWithRequestContext(Object.freeze({...current,ownedWorkspace}),work);
}

function generatedDirectory(workspacePath) {
  if (!isAbsolute(workspacePath)) throw denied();
  const root=realpathSync(workspacePath);
  const directory=join(root,'generated');
  if (isHardBlockedWrite(directory) || isHardBlockedWrite(join(workspacePath,'generated'))) throw denied();
  return ensureChildDirectory(root,'generated');
}

function ensureChildDirectory(root,leaf) {
  const directory=join(root,leaf);
  const fd=openParentDirFd(root);
  try {
    try { _raw.mkdirat(fd,leaf,0o700); }
    catch(error) { if (error.code!=='EEXIST') throw error; }
  } finally { closeSync(fd); }
  // Validate the full directory chain on both creation and EEXIST.
  closeSync(openParentDirFd(directory));
  return directory;
}

// A host-owned store has no caller-defined path, name, approval or producer.
// Pin the existing directory chain before waiting for a renderer. Nothing
// is created until there are bytes to publish. No tool ever inherits the
// private grant by supplying the same path as a workspace.
export async function withPrivateScreenshot(expectedHome,render) {
  const context=currentRequestContext() ?? createRequestContext();
  if (!expectedHome || context.home!==expectedHome) throw denied();
  const home=realpathSync(context.home);
  const canonical=join(home,'desktop','screenshots');
  const path=join(context.home,'desktop','screenshots');
  const owner=new FileIdentityOwner();
  const pinned=[];
  try {
    for(const parent of [home,dirname(canonical),canonical,join(canonical,'generated')]) {
      const lease=owner.capture(parent);
      if (!lease.existed) break;
      if (!lease.original.isDirectory()) throw denied();
      pinned.push(lease);
    }
    let used=false;
    const allowed=()=>{
      if (realpathSync(expectedHome)!==home) throw denied();
      for(const lease of pinned) lease.assertCurrent();
      return true;
    };
    return await render((bytes,signal)=>{
      signal?.throwIfAborted();
      if (used || !pinned.length || (currentRequestContext() ?? createRequestContext()).home!==expectedHome) throw denied();
      used=true;
      allowed();
      ensureChildDirectory(ensureChildDirectory(home,'desktop'),'screenshots');
      if (realpathSync(path)!==canonical) throw denied();
      const ownedWorkspace=Object.freeze({home,path,canonical});
      const target=join(path,'generated','screenshot-'+randomUUID()+'.png');
      return runWithRequestContext(Object.freeze({...context,ownedWorkspace}),
        ()=>publish(target,{workspacePath:path,signal,allowed},()=>({buffer:bytes})));
    });
  } finally { owner.close(); }
}

export function withImageOutput(outputPath, options,produce) {
  return inWorkspace(options?.workspacePath,()=>publish(outputPath,options,produce));
}

async function publish(outputPath,{workspacePath,outputApproval,signal,allowed}={},produce) {
  const identityOwner=new FileIdentityOwner();
  const path=resolve(outputPath);
  const automatic=workspacePath && !outputApproval;
  let committed, backup, started=false, produced=false;
  const check=()=>{
    signal?.throwIfAborted();
    committed?.assertActive();
    if (allowed && !allowed()) throw Object.assign(denied(),{code:'REQUEST_TOOL_DENIED'});
  };
  try {
    check();
    const pre=await precheckHardBlockedWrite(path);
    check();
    if (pre.blocked) throw denied();
    if (automatic && dirname(path)!==resolve(workspacePath,'generated')) throw denied();
    const parent=automatic ? generatedDirectory(workspacePath) : realpathSync(dirname(path));
    const target=join(parent,basename(path));
    if (target!==pre.realPath) throw denied();
    const lease=identityOwner.capture(target);
    if (lease.existed && (!outputApproval || !lease.original.isFile() || lease.original.nlink!==1n)) throw denied();
    const assertActive=()=>{
      check();
      if(realpathSync(dirname(path))!==parent) throw denied();
    };
    // No output bytes exist yet. Approval binds to the requested name and
    // (for replacement) to the actual content that will be displaced.
    const limit = outputApproval?.maxBytes;
    if (lease.existed && (!Number.isSafeInteger(limit) || limit<1)) throw denied();
    const prior = lease.existed ? readRestoreFile(target,{limit}) : null;
    if(outputApproval) {
      const {chatId,sseEmitter}=outputApproval;
      const approval=await requestWrite({path,workspacePath,signal,chatId,sseEmitter,
        isCreate:!lease.existed,bypassGrants:lease.existed,oldHash:prior?.hash,
        contentSize:prior?.bytes.length});
      committed=await commitOperation(approval.operationToken,{
        identityOwner,expectedKinds:[OP_KIND.WRITE_NEW,OP_KIND.WRITE_OVERWRITE]});
      if(committed.resolvedTarget!==target) throw denied();
    }
    const verify=()=>{
      assertActive();
      lease.assertCurrent();
      if (prior) requireRestoreVersion(readRestoreFile(target,{limit}).version,prior.version);
    };
    verify();
    started=true;
    const {buffer,...details}=await produce();
    produced=true;
    verify();
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('Image output is empty.');
    if (prior) {
      backup=await snapshotBeforeWrite(target,{chatId:outputApproval.chatId,requestedBy:'image',
        reason:'overwrite',lexicalPath:path,preReadContent:prior.bytes});
      // Verify the recovery bytes before the exchange, independently
      // from checking for a late write to the destination.
      const copy=join(realpathSync(dirname(backup.beforePath)),basename(backup.beforePath));
      if (readRestoreFile(copy,{limit}).hash!==prior.hash) throw denied();
      verify();
    }
    const {sha256} = publishApprovedFile(lease,buffer,assertActive);
    return {...details,path,bytes:buffer.length,contentSha256:sha256,
      ...(backup && {backupOperationId:backup.operationId})};
  } catch (error) {
    if (!started) error.imageNotStarted=true;
    if (error.code === 'FILE_OUTCOME_UNKNOWN') error.target ??= path;
    if (produced) {
      error.imageProduced=true;
      error.operationId=backup?.operationId ?? randomUUID();
    }
    if(backup) error.backupOperationId=backup.operationId;
    throw error;
  } finally {identityOwner.close();}
}

export function publishGeneratedImage(workspacePath,path,bytes,{signal}={}) {
  if(!workspacePath) throw denied();
  return withImageOutput(path,{workspacePath,signal},()=>({buffer:bytes}));
}
