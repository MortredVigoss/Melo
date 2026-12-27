import { turnLifecycle } from '../../../shared/agent/turnLifecycle.js';
import { closeTurn, findTurn, requireOpenTurn, recordedReply } from './turnState.js';
import { finishPartialImageReply } from './imageTurnState.js';
import {captureWorkspaceBinding} from '../workspace/toolWorkspace.js';
import {capabilityScopeFromState} from '../agent/capabilityContext.js';
import { findArchivedRun } from '../../persistence/turnArchive.js';
import { beginTaskRun, finishTaskRun, interruptedByRestart } from '../task/taskRunLifecycle.js';
import { updateStateAtomically } from '../../state/stateStore.js';
import { MELO_CLOSING } from '../../runtime/liveRuns.js';
import { chatRequestFingerprint, requestError } from './requestContract.js';

export async function beginChatRun(input, context) {
  const fingerprint = chatRequestFingerprint(input);
  let record;
  let replay = null;
  let turnBinding;
  await updateStateAtomically(state => {
    const chat = state.chats.find(chat => chat.id === input.chatId);
    if (!chat) throw requestError('CHAT_NOT_FOUND', 'Chat not found.', 404);
    state.chatRuns ||= [];
    const matches = state.chatRuns.filter(run => run.chatId === input.chatId && run.requestId === context.requestId);
    if (matches.length > 1) throw requestError('REQUEST_ID_CONFLICT','Multiple records claim this request.',409);
    record = matches[0] || findArchivedRun(context.home, input.chatId, { requestId: context.requestId });
    const {decision} = turnLifecycle({
      action:'admit', exists:Boolean(record), matches:record?.fingerprint === fingerprint,
      status:record?.status, replayOnly:input.replayOnly,
    });
    if (decision !== 'start') {
      if (decision === 'conflict') throw requestError('REQUEST_ID_CONFLICT', 'This requestId belongs to different content.', 409);
      if (decision === 'busy') throw requestError('REQUEST_IN_PROGRESS', 'This request is still running. Wait for its result; do not start it again.', 409);
      if (decision !== 'replay') throw requestError('REQUEST_INTERRUPTED', 'This request was cancelled or interrupted. Check its effects before starting a new request.', 409);
      replay = recordedReply(chat, record);
      if (!replay) throw requestError('REPLY_UNAVAILABLE', 'The recorded reply is no longer available.', 410);
      return;
    }
    if (!context.runId || !context.requestId || context.chatId !== input.chatId) {
      throw requestError('INVALID_CHAT_ID', 'Execution context does not match this chat.');
    }
    if(state.chatRuns.some(row=>row.runId===context.runId))
      throw requestError('REQUEST_ID_CONFLICT','A different request already owns this run.',409);
    record = { requestId: context.requestId, runId: context.runId, chatId: input.chatId,
      fingerprint, status: 'running', createdAt: context.startedAt };
    beginTaskRun(state, context);
    const binding = { role: input.agentId || chat.agentId || 'main', project: chat.projectId || null,
      taskId: state.tasks?.find(({execution:e}) => e?.runId === context.runId && e.status === 'running' &&
        e.chatId === input.chatId && e.requestId === context.requestId)?.id || null };
    const capabilityScope=capabilityScopeFromState(state,binding);
    if (!capabilityScope) throw requestError('CAPABILITY_SCOPE_MISSING','Cannot determine the executing Agent.',400);
    turnBinding=Object.freeze({...binding,capabilityScope,workspace:captureWorkspaceBinding(state,chat,binding.project)});
    state.chatRuns.push(record);
  }, { home: context.home });
  return { record, replay, turnBinding };
}

// Called in the SAME transaction as the assistant append, so retries can
// never run tools again merely because the reply's HTTP delivery failed.
export function completeChatRun(state, context, message) {
  const record = requireOpenTurn(state, context);
  closeTurn(record, 'commit', {assistantMessageId:message.id});
  delete record.imageCheckpoint;
  finishTaskRun(state, context, {message});
}

export async function interruptChatRun(context, error, cancelled = context.signal?.aborted === true) {
  let partialReply;
  await updateStateAtomically(state => {
    const record = findTurn(state, context);
    // Melo quit under the turn: nobody stopped it, so it is recorded like one a restart cut off, and never repeated.
    const closing = cancelled && context.signal?.reason?.code === MELO_CLOSING;
    const event = closing ? 'restart' : cancelled ? 'cancel' : 'fail';
    if (!closeTurn(record, event, {errorCode:closing ? MELO_CLOSING : error?.code || error?.name || 'ERROR'})) return;
    partialReply = finishPartialImageReply(state, record);
    finishTaskRun(state, context, closing ? {error:interruptedByRestart()} : {error, cancelled});
  }, { home: context.home });
  return partialReply;
}
