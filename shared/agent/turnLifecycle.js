// A transport and its tool can each report an error. Keep interruption
// information even when the other layer reports a generic failure.
const INTERRUPTED = new Set(['TIMEOUT','TOOL_TIMEOUT','ABORTED','DEADLINE_EXCEEDED','BUDGET_EXHAUSTED','OPERATION_UNCERTAIN','FILE_OUTCOME_UNKNOWN']);
const UNCONFIRMED = new Set(['ECONNRESET','ETIMEDOUT','EPIPE','UND_ERR_SOCKET','CONNECTOR_OUTCOME_UNKNOWN']);
export function interruptionCode(result) {
  if (!result || result.ok) return undefined;
  if (result.meta?.timedOut) return 'TIMEOUT';
  if (result.meta?.aborted) return 'ABORTED';
  const codes = [result.code, result.error, result.meta?.code];
  return codes.find(code => INTERRUPTED.has(code)) ||
    (codes.some(code => UNCONFIRMED.has(code)) || (result.meta?.executionStarted === true && result.meta?.denied === true)
      ? 'OPERATION_UNCERTAIN' : undefined);
}

// Shared turn contract. The durable run, the delivered answer, and the
// transport acknowledgement are independent facts. Only a saved reply can
// be replayed, and only an original successful delivery can continue on its
// own. A caller supplies observed facts, never a proposed next status.
const terminalEvents = Object.freeze({
  commit: 'completed', cancel: 'cancelled', fail: 'failed', restart: 'interrupted',
});

function outcome(value) {
  if (value === 'unverified') return 'partial';
  return ['completed','cancelled','interrupted','needs_user','partial'].includes(value) ? value : 'failed';
}

// Normalize a saved reply or a terminal transport frame. An explicit
// failure at either boundary wins over a successful summary at the other.
export function turnDelivery(payload = {}) {
  const metadata = payload.assistantMessage?.metadata;
  const recorded = metadata?.completion?.outcome;
  const value = recorded && recorded !== 'completed' ? recorded : payload.outcome ?? recorded;
  // Legacy frames can omit the flag, an explicit non-boolean is invalid.
  const saved = payload.messageSaved === undefined || payload.messageSaved === true;
  const status = metadata?.executionError || !saved ? 'failed' : outcome(value);
  // A question to the user is a finished turn, though not a delivered task: nothing goes on by itself after it.
  const asked = status === 'needs_user' && metadata?.completion?.reason === 'USER_QUESTION';
  return {
    outcome: status,
    delivered: status === 'completed',
    phase: status === 'completed' || asked ? 'complete' : status === 'cancelled' ? 'stopped' : 'error',
  };
}

// Only the server knows whether the original request fingerprint matches.
// Never admit a second dispatch for an existing ID, including an unknown
// status loaded from an older archive or a completed but missing reply.
function admission({ exists, matches, status, replayOnly }) {
  if (exists === false) return replayOnly === true ? 'interrupted' : 'start';
  if (exists !== true || matches !== true) return 'conflict';
  if (status === 'running') return 'busy';
  return status === 'completed' ? 'replay' : 'interrupted';
}

function continuation({ delivered, saved, replayed, current, requiresReview, pending }) {
  if (delivered !== true || saved !== true || replayed !== false ||
      current !== true || requiresReview !== false) return 'hold';
  return pending === true ? 'wait' : pending === false ? 'continue' : 'hold';
}

function retry({ interrupted, exact, checkpoint, paid, sameContent, explicitRestart }) {
  // A verified checkpoint continues a cursor. An exact replay only asks
  // for the original request ID. Neither authorizes a fresh billed attempt.
  if (explicitRestart === true) return 'new';
  if (checkpoint === true) return 'resume';
  if (exact === true) return 'replay';
  if (interrupted === false) return 'new';
  if (interrupted === true && paid === false && sameContent === false) return 'new';
  return 'confirm';
}

// A transport returning a previous result is not a new execution. The trace
// describes this dispatch; the receipt describes the logical operation.
// Pass only facts owned by the executor, never a model-authored envelope.
export function toolSettlement(input = {}) {
  const {ok,code,error,status} = input;
  const replayed = input.replayed === true;
  const operationId = typeof input.operationId === 'string' && /^[a-zA-Z0-9_.:-]{1,256}$/.test(input.operationId)
    ? input.operationId : undefined;
  const refused = input.refused === true || status === 'refused';
  const executed = input.started === true && !replayed && !refused;
  const unknown = input.uncertain === true || status === 'uncertain' || status === 'running' ||
    (replayed && (!operationId || refused)) || (executed && (typeof ok !== 'boolean' || !!interruptionCode({ok,code,error})));
  const outcome = unknown ? 'uncertain' : refused || (!replayed && !executed) ? 'refused' :
    input.partial === true || status === 'partial' ? 'partial' : ok === true && status !== 'failed' ? 'succeeded' : 'failed';
  return {
    receipt: { ...(operationId && {operationId}), ...(replayed && {replayed:true}), outcome },
    executed, hold: outcome === 'uncertain' || outcome === 'partial',
    effectState: !executed ? 'not_started' : unknown ? 'unknown' : outcome === 'succeeded' ? 'returned' : 'error_returned',
  };

}

// Recovery is a projection of a durable checkpoint, never a grant. Only
// evidence verified by the host belongs in the delivered set. An operation
// that might already have left the device is not eligible for dispatch.
function recover({items, bindingMatches, authorized, explicitResume}) {
  const invalid = {decision:'hold',completedIds:[],resumeIds:[],reviewIds:[]};
  if (!Array.isArray(items) || !items.length || items.length > 128) return invalid;
  const seen = new Set(), completedIds = [], resumeIds = [], reviewIds = [];
  const resume = bindingMatches === true && authorized === true && explicitResume === true;
  for (const item of items) {
    const id = item?.id;
    if (typeof id !== 'string' || id.length > 128 || !id || id.trim() !== id || seen.has(id) ||
        !['pending','dispatched','saved','unknown','failed','cancelled'].includes(item.status) ||
        (item.verified !== undefined && typeof item.verified !== 'boolean') ||
        (item.verified && item.status !== 'saved')) return invalid;
    seen.add(id);
    if (item.status === 'saved' && item.verified === true) completedIds.push(id);
    else if (item.status === 'pending') {
      if (resume) resumeIds.push(id);
    } else reviewIds.push(id);
  }
  const decision = completedIds.length === items.length ? 'complete'
    : resumeIds.length ? 'resume' : reviewIds.length ? 'review' : 'hold';
  return {decision,completedIds,resumeIds,reviewIds};
}

export function turnLifecycle(input = {}) {
  switch (input.action) {
    case 'toolResult': return toolSettlement(input);

    case 'recover': return recover(input);
    case 'admit': return {decision: admission(input)};
    case 'transition': {
      const { status, event } = input;
      // First terminal event wins. Restart recovery, cancellation and
      // late model results use this same transition inside the state lock.
      if (status !== 'running' || !Object.hasOwn(terminalEvents, event)) return {decision:'ignore',status};
      return {decision:'finish', status:terminalEvents[event]};
    }
    case 'delivery': return turnDelivery(input);
    case 'continuation': return {decision: continuation(input)};
    case 'retry': return {decision: retry(input)};
    case 'failure': {
      if (input.discarded === true) return {decision:'discard'};
      if (input.saved === true) return {decision:'settle'};
      // Stop drops an ordinary draft. Retain paid attempts separately
      // so stopping an HTTP wait never grants permission to charge again.
      if (input.cancelled === true && !input.paid) return {decision:'discard'};
      const uncertain = input.interrupted === true || input.paid === true ||
        ['REQUEST_IN_PROGRESS','REQUEST_INTERRUPTED','STREAM_INTERRUPTED','REPLY_UNAVAILABLE'].includes(input.code);
      return {decision:input.cancelled === true ? 'park' : 'recover', interrupted:uncertain};
    }
    default: return {decision:'hold'};
  }
}
