// Supplements belong to one turn. HTTP acknowledgements and model reads can
// arrive after another turn has started, even in the same chat.
import { startGoal, amendGoal, remainingAmendmentChars } from '../../../shared/agent/goal.js';
import { randomUUID } from 'node:crypto';
import { getRequestNetworkPolicy } from '../../../shared/agent/retrieval/requestPolicy.js';
import { AGENT_LOOP_CONTRACT } from '../../runtime/agentLoopContract.js';
import { currentRequestContext } from '../../runtime/requestScope.js';

const SUPPLEMENT = AGENT_LOOP_CONTRACT.supplement;
export const supplementLimit = SUPPLEMENT.maxChars;
const runs = new Map();
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);

function current(chatId, { home, requestId } = {}) {
  // A run without a binding is the in-process, single-lane compatibility API.
  return runs.get(chatId)?.find(run =>
    (!run.home || run.home === home) && (!requestId || !run.requestId || run.requestId === requestId));
}

// A separate follow-up has no authority to reset the turn's restrictions.
// Record only prohibitions, never the text, credentials or positive grants.
const limits = ['toolsForbidden','localToolsForbidden','fetchForbidden','searchForbidden','appSearchForbidden','publicSocialOnly','contextOnly','localSearch'];
function rememberLimits(run, policy) {
  for (const key of limits) if (policy?.[key]) run.restrictions[key] = true;
  if (run.restrictions.fetchForbidden || run.restrictions.publicSocialOnly) run.media.abort();
}

// This signal belongs to the captured turn. Do not look up a later run in
// the same chat from an extractor or consume the amendment on its behalf.
export function remoteMediaSignal(chatId, context) {
  return current(chatId, context)?.media.signal;
}

// Read pending limits without marking text consumed. A team or an image
// shortcut can return before the lead ever receives an amendment.
export function supplementPolicy(chatId, policy, context = currentRequestContext()) {
  const run = current(chatId, context);
  if (!run) return policy;
  rememberLimits(run, policy);
  // Capture the owner once. Actors inherit this object across context
  // spreads and budget changes. Only the original turn can tighten it.
  const view = { ...policy };
  for (const key of limits) {
    const initial = policy?.[key];
    Object.defineProperty(view, key, { enumerable: true, get: () => run.restrictions[key] || initial });
  }
  return Object.freeze(view);
}

export function beginSupplements(chatId, { home, requestId } = {}, content = '') {
  if (!chatId) return null;
  const run = { home, requestId, queued: [], used: [], byId: new Map(), media: new AbortController(), restrictions: {} };
  run.review = startGoal(content, '', [{ role:'user', content }]);
  if (content) rememberLimits(run, getRequestNetworkPolicy(content));
  runs.set(chatId, [...(runs.get(chatId) || []), run]);
  return run;
}

export function addSupplement(chatId, text, { requestId, supplementId, afterId, home = currentRequestContext()?.home } = {}) {
  // Only unbound in-process turns may omit both IDs.
  const identified = requestId !== undefined || supplementId !== undefined;
  if (identified && (!validId(requestId) || !validId(supplementId))) return null;
  const run = current(chatId, { home, requestId });
  if (typeof text !== 'string') return null;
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
  rememberLimits(run, getRequestNetworkPolicy(clean));
  run.byId.set(id, entry);
  run.queued.push(entry);
  return entry;
}

export function takeSupplements(chatId, goal) {
  const run = current(chatId, currentRequestContext());
  if (!run?.queued.length) return [];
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

export function usedSupplements(chatId) {
  return [...(current(chatId, currentRequestContext())?.used || [])];
}

// End exactly the supplied turn. A duplicate close cannot consume another run.
export function endSupplements(chatId, run = current(chatId, currentRequestContext())) {
  if (!run) return [];
  const rest = (runs.get(chatId) || []).filter(entry => entry !== run);
  if (rest.length) runs.set(chatId, rest); else runs.delete(chatId);
  return run.queued.splice(0);
}
export const supplementMessage = entries => `${SUPPLEMENT.prefix}${SUPPLEMENT.separator}${entries.map(entry => entry.text).join(SUPPLEMENT.separator)}`;
