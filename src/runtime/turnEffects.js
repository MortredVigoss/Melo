import { interruptionCode, operationOutcome, replacementTarget, toolEffect } from '../../shared/agent/toolEffects.js';
import { toolCallFingerprint } from '../../shared/agent/repeatGuard.js';
import { runtimeMessage } from '../../shared/agent/runtimeMessages.js';

import { recoveryReceipt } from '../domain/activity/activityLog.js';
import { canonicalToolCode } from '../tools/toolResult.js';

const effectKey = (toolId,args,workspace) => JSON.stringify([workspace || '', toolCallFingerprint(toolId,args)]);
// Blocking is shared across the whole turn. Showing an earlier receipt
// requires the same actor, turn, task, workspace and exact operation.
const receiptOwner = context => JSON.stringify([context?.home,context?.runId,context?.requestId,context?.chatId,
  context?.turnBinding?.taskId,context?.turnBinding?.project,context?.turnBinding?.role,context?.capabilityScope?.agentId]);

function recoverySnapshot(result) {
  if (result?.ok !== false || result.meta?.outcome !== 'uncertain') return null;
  const receipt = recoveryReceipt(result.meta);
  receipt.code = canonicalToolCode(result.code || result.error || result.meta.code);
  return Object.freeze(receipt);
}

function replayRecovery(entry, actor, context) {
  if (!entry?.recovery || entry.actor !== actor || entry.owner !== receiptOwner(context)) return null;
  const receipt = entry.recovery;
  return {
    ok:false, status:'error', code:receipt.code, error:receipt.code,
    output:[receipt.code, receipt.operationId && 'operationId='+receipt.operationId,
      'Read-only review required. Do not repeat the effect.',receipt.path,receipt.recoveryPath].filter(Boolean).join(' '),
    meta:{...receipt,executionStarted:false,priorStatus:entry.status,replayed:true},
  };
}

// The shared loop may refuse a duplicate before the executor receives it.
// Lookup only: never create a reservation or authorize another effect.
export function turnRecovery(context, toolId, args, workspacePath) {
  const prior = context?.turnEffects?.entries.get(effectKey(toolId,args,workspacePath));
  return replayRecovery(prior,context?.budget || null,context);
}

// One ledger per user turn, shared by the lead and every descendant. Reserve
// synchronously before awaiting permission/execution so concurrent jobs cannot
// both dispatch the same effect. Entries never authorize an operation.
//
// A declared write is not repeated. A direct full-file restoration after
// a different successful replacement is a change from the current value.
// An `unknown` effect (bash, MCP tools without a read-only hint,
// browser actions) repeats only for the actor that already ran it and only
// after that run finished without interruption: paging or listing a directory
// stays possible, while a second member or the lead cannot replay it. A tool
// may refine its own effect per call through `effectFor(args)`.
export function createTurnEffects() { return { active: false, entries: new Map() }; }
export function reserveTurnEffect(ledger, tool, args, workspacePath, actor = null, invocationId, locale='zh', context) {
  if (!ledger) return null;
  let effect = toolEffect(tool.id, args, tool);
  // A read, or a project check (`compute`: tests, build, lint), repeats nothing outside the project.
  if (effect === 'unknown' && typeof tool.effectFor === 'function') { const refined = tool.effectFor(args); if (refined === 'read' || refined === 'compute') effect = refined; }
  if (!['write', 'unknown'].includes(effect)) return null;
  const key = effectKey(tool.id,args,workspacePath);
  const previousCall = invocationId && ledger.invocations?.get(invocationId);
  if (previousCall && previousCall !== key) return { result: {
    ok:false,error:'OPERATION_ID_CONFLICT',output:runtimeMessage('operationIdentityConflict',locale),
    meta:{denied:true,executionStarted:false},
  } };
  const prior = ledger.entries.get(key);
  const target = replacementTarget(tool.id, args);
  const pathKey = target && JSON.stringify([workspacePath || '', target]);
  const latest = pathKey && ledger.replacements?.get(pathKey);
  const restore = !ledger.active && prior?.status === 'successful' && prior.actor === actor &&
    latest?.status === 'successful' && latest.actor === actor && latest !== prior;
  // A timeout ends the wait, not necessarily the underlying operation. Guard
  // that gap even in direct chat (no task receipt and no member yet).
  const repeatedEffect = effect === 'write' || prior?.status === 'pending' || prior?.interrupted ||
    (ledger.active && prior?.actor !== actor);
  const blocked = prior && (previousCall || (!restore && repeatedEffect));
  if (blocked) return { result: replayRecovery(prior,actor,context) || { ok: false, error: 'TURN_EFFECT_ALREADY_ATTEMPTED',
    output: `This operation was already ${prior.status} in this turn. Read or verify its result; do not repeat the effect.`,
    meta: { executionStarted: false, priorStatus: prior.status } } };
  const owner = receiptOwner(context);
  const entry = { status: 'pending', actor }; ledger.entries.set(key, entry);
  if (invocationId) (ledger.invocations ??= new Map()).set(invocationId,key);
  if (pathKey) (ledger.replacements ??= new Map()).set(pathKey, entry);
  return { finish(result) {
    if (ledger.entries.get(key) !== entry || entry.status !== 'pending') return;
    const outcome = operationOutcome(result);
    const recovery = recoverySnapshot(result);
    if (outcome === 'unstarted' && !recovery) {
      if (invocationId) ledger.invocations.delete(invocationId);
      if (pathKey && ledger.replacements.get(pathKey) === entry) {
        if (latest) ledger.replacements.set(pathKey, latest);
        else ledger.replacements.delete(pathKey);
      }
      if (prior) ledger.entries.set(key, prior);
      else ledger.entries.delete(key);
      return;
    }
    entry.status = recovery ? 'uncertain' : outcome;
    if (recovery) Object.assign(entry,{recovery,owner});
    entry.interrupted = Boolean(recovery || interruptionCode(result));
  } };
}
