import { turnLifecycle } from '../../../shared/agent/turnLifecycle.js';
import { requestError } from './requestContract.js';

// Operate only on the state passed to the atomic writer. Request IDs are
// scoped to a chat, and an archived record can never receive new writes.
export function findTurn(state, context) {
  return state.chatRuns?.find(run => run.runId === context.runId &&
    run.requestId === context.requestId && run.chatId === context.chatId);
}

export function requireOpenTurn(state, context) {
  const run = findTurn(state, context);
  if (run?.status !== 'running') throw requestError('REQUEST_INTERRUPTED', 'This turn is no longer active.', 409);
  return run;
}

export function closeTurn(run, event, details) {
  const next = turnLifecycle({action:'transition', status:run?.status, event});
  if (next.decision !== 'finish') return false;
  Object.assign(run, details, {status:next.status, finishedAt:new Date().toISOString()});
  return true;
}

// Old archives may predate the metadata fields. An explicit conflict is
// never compatible, even when both messages carry the same local id.
export function recordedReply(chat, run) {
  if (!run.assistantMessageId) return;
  const replies = (chat.messages || []).filter(({role,id,metadata}) => role === 'assistant' && id === run.assistantMessageId &&
    (metadata?.turnRequestId == null || metadata.turnRequestId === run.requestId) &&
    (metadata?.runId == null || metadata.runId === run.runId) &&
    (metadata?.chatId == null || metadata.chatId === run.chatId));
  return replies.length === 1 ? replies[0] : undefined;
}
