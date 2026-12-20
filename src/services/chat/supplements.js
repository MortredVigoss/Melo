import { currentLoopTrace } from '../../runtime/loopTrace.js';
import { TURN_LIMITS, amendmentAccess } from '../../../shared/agent/turnAccess.js';
// Supplements belong to one turn. HTTP acknowledgements and model reads can
// arrive after another turn has started, even in the same chat.
import { startGoal, amendGoal, remainingAmendmentChars } from '../../../shared/agent/goal.js';
import { turnAccessBinding, createTurnAccess, restrictTurn } from '../../runtime/turnAccess.js';
import { randomUUID } from 'node:crypto';
import { getRequestNetworkPolicy, requestAllowsTool } from '../../../shared/agent/retrieval/requestPolicy.js';
import { AGENT_LOOP_CONTRACT } from '../../runtime/agentLoopContract.js';
import { currentRequestContext } from '../../runtime/requestScope.js';

const SUPPLEMENT = AGENT_LOOP_CONTRACT.supplement;
export const supplementLimit = SUPPLEMENT.maxChars;
const runs = new Map();
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);

function current(chatId, { home, requestId, requestToolPolicy } = {}) {
  // The durable ID is intentionally reusable for replay. Once bound, a
  // callback can only observe the original in-memory execution.
  const bound = turnAccessBinding(requestToolPolicy);
  // A run without a binding is the in-process, single-lane compatibility API.
  return runs.get(chatId)?.find(run =>
    (!bound || run.access.binding === bound) &&
    (!run.home || run.home === home) && (!requestId || !run.requestId || run.requestId === requestId));
}

// Capture a single live policy. Reading or tightening restrictions never
// acknowledges the text on behalf of a model or a delegated member.
export function remoteMediaSignal(chatId, context) {
  const binding = turnAccessBinding(context?.requestToolPolicy) ?? current(chatId,context)?.access.binding;
  return binding?.mediaSignal;
}

export function supplementPolicy(chatId, policy, context = currentRequestContext()) {
  const owner = current(chatId,context)?.access;
  const inherited = context?.requestToolPolicy;
  const next = inherited && inherited !== policy ? restrictTurn(inherited,policy) : policy;
  return !owner || turnAccessBinding(next) ? next : owner.bind(next);
}

export function beginSupplements(chatId, { home, requestId } = {}, content = '') {
  if (!chatId) return null;
  const access = createTurnAccess(getRequestNetworkPolicy(content));
  const run = { home, requestId, initial:String(content ?? '').trim(), imagePlan:null, queued: [], used: [], byId: new Map(), access,
    get restrictions() { return access.restrictions; } };
  run.review = startGoal(content, '', [{ role:'user', content }]);
  runs.set(chatId, [...(runs.get(chatId) || []), run]);
  return run;
}

function applyNote(run, text) {
  if (text === run.initial) return;
  const decision = amendmentAccess(text, run.imagePlan);
  run.imageStop ||= decision.imageStop;
  run.access.restrict(decision.policy);
  // Supplements arrive on a separate HTTP request. Record only structural
  // transitions on the original turn, never the supplement or the plan.
  if (decision.imageStop === 'IMAGE_PLAN_CHANGED') run.observe?.('image.plan.changed');
  const tools = decision.policy.toolsForbidden === true;
  const images = decision.imageStop === 'IMAGE_PERMISSION_REVOKED';
  const offline = decision.policy.fetchForbidden === true;
  if (tools || images || offline) run.observe?.('authority.tightened',{tools,images,offline});
}

// The plan is resolved after any attachment hydration. Re-evaluate pending
// amendments in order, including those already read by a member. Unplanned
// fallback tools get no implicit authority over a newly selected input.
export function bindImagePlan(chatId, context, plan = {}) {
  const run = current(chatId,context);
  if (!run) return () => null;
  run.imagePlan = plan;
  const trace = currentLoopTrace();
  run.observe = trace && ((type,data) => trace.root.record({type,data},trace.context));
  for (const {text} of run.byId.values()) applyNote(run,text);
  return () => run.imageStop;
}

export function addSupplement(chatId, text, { requestId, supplementId, afterId, home = currentRequestContext()?.home } = {}) {
  // Only unbound in-process turns may omit both IDs.
  const identified = requestId !== undefined || supplementId !== undefined;
  if (identified && (!validId(requestId) || !validId(supplementId))) return null;
  const run = current(chatId, { home, requestId });
  if (typeof text !== 'string') return null;
  if (run?.sealed) {
    const previous = run.byId.get(supplementId);
    return previous?.text === text.trim() ? previous : null;
  }
  if (text.length > supplementLimit) {
    if (run && run.requestId === requestId) run.requiresReview = true;
    throw Object.assign(new Error('Supplement exceeds the turn limit of ' + SUPPLEMENT.maxChars + ' characters.'),
      {code:'SUPPLEMENT_TOO_LONG', statusCode:413, maxChars:SUPPLEMENT.maxChars});
  }
  const clean = text.trim();
  if (!run || !clean || requestId !== run.requestId) return null;
  // Reject gaps before mutating the budget or restrictions. Retrying a
  // consumed predecessor still resolves via byId for this exact turn.
  if (afterId !== undefined && (!validId(afterId) || afterId === supplementId || !run.byId.has(afterId))) return null;
  const id = supplementId ?? randomUUID();
  const previous = run.byId.get(id);
  if (previous) return previous.text === clean ? previous : null;
  const maxChars = remainingAmendmentChars(run.review);
  if (clean.length > maxChars) {
    run.requiresReview = true;
    throw Object.assign(new Error('Supplement exceeds the remaining review capacity. Keep it as a separate draft.'),
      {code:'SUPPLEMENT_TOO_LONG', statusCode:413, maxChars});
  }
  run.review = amendGoal(run.review, clean);
  const entry = { id, text: clean };
  applyNote(run,clean);
  run.byId.set(id, entry);
  run.queued.push(entry);
  return entry;
}

export function takeSupplements(chatId, goal) {
  const run = current(chatId, currentRequestContext());
  if (!run?.queued.length || run.sealed) return [];
  // A resolved or compacted goal can have less room than the original
  // message. Recheck the whole batch before moving any entry to used.
  if (goal) {
    let next = goal;
    for (const entry of run.queued) {
      if (entry.text.length > remainingAmendmentChars(next)) {
        run.requiresReview = true;
        return [];
      }
      next = amendGoal(next, entry.text);
    }
    // Keep only the source and amendments, never the model response,
    // tool evidence or the previous verdict held by a live goal.
    const { original, amendments, fullSource, goalLimit, goalTruncated } = next;
    run.review = { original, amendments, fullSource, goalLimit, goalTruncated, revision: next.revision };
  }
  const taken = run.queued.splice(0);
  run.used.push(...taken);
  return taken;
}

// Freeze intake before queuing the final write. A duplicate post can still
// retrieve its acknowledgement, but no later amendment can invalidate the
// policy stored with the reply. Read actual limits before closing authority.
export function sealSupplements(chatId, context) {
  const run = current(chatId, context);
  if (run) run.sealed = true;
  const limits = run?.restrictions ?? context.requestToolPolicy;
  return {
    used: [...(run?.used || [])],
    // The only retryable refusal currently comes from a remote image
    // service. A network denial during finalization retires that retry too.
    imageStop: run?.imageStop || (!requestAllowsTool('image_generation',limits) ? 'IMAGE_PERMISSION_REVOKED' : null),
    requiresReview: !!run?.requiresReview || TURN_LIMITS.some(key => limits?.[key] === true),
  };
}

export function usedSupplements(chatId) {
  return [...(current(chatId, currentRequestContext())?.used || [])];
}

// End exactly the supplied turn. A duplicate close cannot consume another run.
export function endSupplements(chatId, run = current(chatId, currentRequestContext())) {
  if (!run) return [];
  const rest = (runs.get(chatId) || []).filter(entry => entry !== run);
  if (rest.length) runs.set(chatId, rest); else runs.delete(chatId);
  run.access.close();
  return run.queued.splice(0);
}
export const supplementMessage = entries => `${SUPPLEMENT.prefix}${SUPPLEMENT.separator}${entries.map(entry => entry.text).join(SUPPLEMENT.separator)}`;
