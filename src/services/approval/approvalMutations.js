import {bindFileApproval, checkFileApproval} from './fileAuthority.js';
import { serverText } from '../../shared/serverText.js';
import {bindConnectorApproval, checkConnectorApproval} from './connectorAuthority.js';
import {creationProjectId} from '../../domain/project/projectMembership.js';
import {effectiveAgentProfile} from '../../state/agentProfiles.js';
import {hasCapability} from '../../domain/agent/capabilities.js';
import { createRequestContext } from '../../runtime/requestContext.js';
import { currentRequestContext, runWithRequestContext } from '../../runtime/requestScope.js';
// Approval mutation handlers — sub-phase 7d-5ε commit 3 of the
// desktopStore decomposition. byte-for-byte port (CLAUDE.md §5).
//
// Three exported approval-domain entries server.js calls. `executeApproval`
// is the most interesting: it dispatches on `approval.kind` to the
// matching workspace / connector mutation. After 7d-5ε commit 1 (external
// connector) and the workspace-mutations extraction in this same commit,
// none of those targets reach back into desktopStore.

import { randomUUID } from 'node:crypto';
import { nowIso } from '../../shared/helpers.js';
import { updateStateAtomically } from '../../state/stateStore.js';
import { findApprovalById } from '../../state/stateLookups.js';
import { getDesktopBootstrap } from '../desktop/bootstrap.js';
import {
  normalizeApproval,
  normalizeApprovals,
} from '../../domain/approval/approvalService.js';
import {
  runLocalCommand,
  saveWorkspaceFile,
  applyArtifactToWorkspaceFile,
} from '../workspace/workspaceMutations.js';
import { invokeExternalConnectorTool } from '../connector/externalConnectorMutations.js';

export async function createApproval({
  kind,
  title,
  description,
  payload,
  projectId,
  chatId,
}) {
  if (!currentRequestContext()) return runWithRequestContext(createRequestContext(), () => createApproval(...arguments));
  const home = currentRequestContext().home;
  await updateStateAtomically(async state => {
    const inheritedProjectId=creationProjectId(state,{projectId,chatId,operation:'approval'});
    const boundPayload = kind === 'external-tool'
      ? {connectorId:payload?.connectorId,toolName:String(payload?.toolName || '').trim(),input:payload?.input,projectId:inheritedProjectId}
      : ['command','file-save','artifact-apply'].includes(kind) ? {...payload,projectId:inheritedProjectId,chatId:chatId || null} : payload;
    const approval = normalizeApproval({
      id: randomUUID(),
      kind,
      title: String(title || '').trim() || 'Pending approval',
      description: String(description || '').trim(),
      payload: boundPayload,
      projectId: inheritedProjectId,
      chatId: chatId || null,
      status: 'pending',
      createdAt: nowIso(),
      updatedAt: nowIso(),
    });

    await bindFileApproval(state,approval,home);
    bindConnectorApproval(state, approval);
    state.approvals.unshift(approval);
    state.approvals = normalizeApprovals(state.approvals);
    return state;
  });
  return getDesktopBootstrap();
}

export async function rejectApproval(approvalId) {
  if (!currentRequestContext()) return runWithRequestContext(createRequestContext(), () => rejectApproval(...arguments));
  await updateStateAtomically(state => {
    const approval = findApprovalById(state, approvalId);
    if (!approval) {
      throw new Error('Approval request not found.');
    }

    if (!['pending', 'uncertain'].includes(approval.status)) throw Object.assign(new Error('Approval is no longer pending.'), { code: 'APPROVAL_NOT_PENDING', statusCode: 409 });
    const uncertain = approval.status === 'uncertain';
    approval.status = 'rejected';
    approval.updatedAt = nowIso();
    approval.resultSummary = uncertain ? '用户核对后关闭记录；此前操作结果未确认，不代表已撤销。' : 'Request rejected.';
    state.approvals = normalizeApprovals(state.approvals);
    return state;
  });
  return getDesktopBootstrap();
}

export async function executeApproval(approvalId) {
  if (!currentRequestContext()) return runWithRequestContext(createRequestContext(), () => executeApproval(...arguments));
  const home = currentRequestContext().home;
  let approval;
  let replayed = false;
  await updateStateAtomically(async latestState => {
    approval = findApprovalById(latestState, approvalId);
    if (!approval) throw new Error('Approval request not found.');
    if (approval.status === 'approved') { replayed = true; return; }
    if (approval.status !== 'pending') {
      throw Object.assign(new Error('Approval is no longer pending.'), { code: 'APPROVAL_NOT_PENDING', statusCode: 409 });
    }
    const chat=latestState.chats.find(c=>c.id===approval.chatId);
    if(approval.chatId && !chat) throw Object.assign(new Error('对话已删除，不能执行此审批。'),{code:'CHAT_NOT_FOUND',statusCode:409});
    if(chat && (chat.projectId || null)!==(approval.projectId || null)) throw Object.assign(new Error('对话项目已变化，请重新发起审批。'),{code:'WORKSPACE_CHANGED',statusCode:409});
    if (chat && approval.kind === 'command') {
      const profile=effectiveAgentProfile(latestState,chat.agentId || 'main',chat.projectId), caps=profile.capabilities;
      if (!hasCapability(caps,'runCommands')) throw Object.assign(new Error('Agent capability no longer permits this action.'),{code:'CAPABILITY_DENIED',statusCode:403});
    }
    if (['file-save','artifact-apply'].includes(approval.kind)) await checkFileApproval(latestState,approval,home);
    if (approval.kind === 'external-tool') checkConnectorApproval(latestState,approval);
    approval.status = 'running';
    approval.updatedAt = nowIso();
    approval.resultSummary = 'Running approved action...';
    latestState.approvals = normalizeApprovals(latestState.approvals);
  });
  if (replayed) return { bootstrap: await getDesktopBootstrap(), replayed: true };

  // Keep this observation outside the action's return value. A workspace
  // write or command can finish before its metadata or bootstrap is saved.
  let localEffect = false;
  const observed = () => { localEffect = true; };
  let result;
  try {
    switch (approval.kind) {
      case 'command':
        result = await runLocalCommand(approval.payload,observed);
        break;
      case 'file-save':
        result = await saveWorkspaceFile(approval.payload,approval.id,observed);
        break;
      case 'artifact-apply':
        result = await applyArtifactToWorkspaceFile(approval.payload,approval.id,observed);
        break;
      case 'external-tool':
        // This transaction stores the terminal claim and its matching receipt together.
        result = await invokeExternalConnectorTool(approval.payload,approval.id);
        return {...result, bootstrap:await getDesktopBootstrap()};
      default:
        throw new Error(`Unsupported approval kind: ${approval.kind}`);
    }

    await updateStateAtomically(latestState => {
      const completedApproval = findApprovalById(latestState, approvalId);
      if (!completedApproval || completedApproval.status !== 'running') {
        return latestState;
      }

      if (approval.kind === 'command' && result?.commandRun?.success !== true) {
        completedApproval.status = localEffect ? 'uncertain' : 'failed';
        completedApproval.updatedAt = nowIso();
        completedApproval.resultSummary = localEffect ? serverText('approvalOutcomeUnknown') :
          result?.commandRun?.label || 'Command failed.';
        return;
      }
      completedApproval.status = 'approved';
      completedApproval.updatedAt = nowIso();
      completedApproval.executedAt = nowIso();
      completedApproval.resultSummary =
        result?.commandRun?.label ||
        result?.publishedPath ||
        'Action completed.';
      latestState.approvals = normalizeApprovals(latestState.approvals);
      return latestState;
    });
  } catch (cause) {
    const error = localEffect ? Object.assign(new Error(serverText('approvalOutcomeUnknown'), {cause}),
      {code:'APPROVAL_OUTCOME_UNKNOWN', statusCode:500}) : cause;
    const unknown = localEffect || ['CONNECTOR_OUTCOME_UNKNOWN','FILE_OUTCOME_UNKNOWN'].includes(error.code);
    await updateStateAtomically(latestState => {
      const failedApproval = findApprovalById(latestState, approvalId);
      if (!failedApproval || failedApproval.status !== 'running') {
        return latestState;
      }

      // Once a side effect may have happened, never describe it as a refusal.
      // A bootstrap failure after a committed receipt cannot undo that receipt.
      failedApproval.status = unknown ? 'uncertain' : 'failed';
      failedApproval.updatedAt = nowIso();
      failedApproval.resultSummary = error.message;
      latestState.approvals = normalizeApprovals(latestState.approvals);
      return latestState;
    }).catch(storageError => {
      // If even this write fails, the durable running claim still prevents
      // replay and becomes uncertain on startup. Keep the warning actionable.
      if (!unknown) throw storageError;
      error.receiptErrorCode = storageError.code || 'STORAGE_FAILED';
    });
    throw error;
  }
  // Refresh outside the execution catch. A rendering failure must not
  // change a terminal approval or be reported as a failed action.
  return {...result, bootstrap:await getDesktopBootstrap()};
}
