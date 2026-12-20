// No absolute locations, private diagnostics or raw arguments in recovery
// receipts. The operation id and the two display names survive replay.
import { basename, isAbsolute, relative, sep } from 'node:path';
import { redactSecretsInText } from './secretRedaction.js';

function visible(path,workspace) {
  if (typeof path!=='string' || !isAbsolute(path)) return;
  const local = workspace && isAbsolute(workspace) ? relative(workspace,path) : '';
  const display = local && !isAbsolute(local) && !local.split(sep).includes('..')
    ? local.split(sep).join('/') : basename(path);
  if (!display || /[\\\u0000-\u001f]/u.test(display) || redactSecretsInText(display)!==display) return;
  return display;
}

export function fileReviewPaths(recovery,workspacePath) {
  return {target:visible(recovery.target,workspacePath),recoveryPath:visible(recovery.recoveryPath,workspacePath)};
}

export function fileReviewResult(recovery, {workspacePath,operationId,backupOperationId}) {
  const {target:path,recoveryPath} = fileReviewPaths(recovery,workspacePath);
  const code = 'FILE_OUTCOME_UNKNOWN';
  return {
    ok:false, error:code,
    output:[code,'operationId='+operationId,'Read-only review required. Do not repeat the write.',
      path,recoveryPath].filter(Boolean).join(' '),
    meta:{code,outcome:'uncertain',operationId,...(backupOperationId && {backupOperationId}),
      path,recoveryPath,published:recovery.published,executionStarted:recovery.published===true},
  };
}

export function filePublicationFailure(error,{workspacePath,lexicalPath,realPath,backupOperationId}) {
  if (error.code==='FILE_OUTCOME_UNKNOWN') {
    return fileReviewResult(error,{workspacePath,operationId:backupOperationId,backupOperationId});
  }
  return {
    ok:false,error:error.code || 'COMMIT_FAILED',output:error.message,
    meta:{lexicalPath,realPath,backupOperationId,raceKind:error.raceKind},
  };
}
