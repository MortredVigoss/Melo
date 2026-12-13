// Supplements belong to one turn. HTTP acknowledgements and model reads can
// arrive after another turn has started, even in the same chat.
import { randomUUID } from 'node:crypto';
import { getRequestNetworkPolicy } from '../../../shared/agent/retrieval/requestPolicy.js';
import { AGENT_LOOP_CONTRACT } from '../../runtime/agentLoopContract.js';
import { currentRequestContext } from '../../runtime/requestScope.js';

const SUPPLEMENT = AGENT_LOOP_CONTRACT.supplement;
const runs = new Map();
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);

function current(chatId, { home, requestId } = {}) {
  // A run without a binding is the in-process, single-lane compatibility API.
  return runs.get(chatId)?.find(run =>
    (!run.home || run.home === home) && (!requestId || !run.requestId || run.requestId === requestId));
}

// A separate follow-up has no authority to reset the turn's restrictions.
// Record only prohibitions, never the text, credentials or positive grants.
const limits = ['toolsForbidden','fetchForbidden','searchForbidden','appSearchForbidden','publicSocialOnly','contextOnly','localSearch'];
function rememberLimits(run, policy) {
  for (const key of limits) if (policy?.[key]) run.restrictions[key] = true;
}

// Read pending limits without marking text consumed. A team or an image
// shortcut can return before the lead ever receives an amendment.
export function supplementPolicy(chatId, policy, context = currentRequestContext()) {
  const run = current(chatId, context);
  if (!run) return policy;
  rememberLimits(run, policy);
  return Object.freeze({ ...policy, ...run.restrictions });
}

export function beginSupplements(chatId, { home, requestId } = {}, content = '') {
  if (!chatId) return null;
  const run = { home, requestId, queued: [], used: [], byId: new Map(), restrictions: {} };
  if (content) rememberLimits(run, getRequestNetworkPolicy(content));
  runs.set(chatId, [...(runs.get(chatId) || []), run]);
  return run;
}

export function addSupplement(chatId, text, { requestId, supplementId, home = currentRequestContext()?.home } = {}) {
  // Older clients send neither id. Never downgrade a malformed or stale pair
  // to the currently executing turn.
  const identified = requestId !== undefined || supplementId !== undefined;
  if (identified && (!validId(requestId) || !validId(supplementId))) return null;
  const run = current(chatId, { home, requestId });
  const clean = String(text || '').trim();
  if (clean.length > SUPPLEMENT.maxChars) {
    throw Object.assign(new Error('Supplement exceeds the turn limit of ' + SUPPLEMENT.maxChars + ' characters.'),
      {code:'SUPPLEMENT_TOO_LONG', statusCode:413, maxChars:SUPPLEMENT.maxChars});
  }
  if (!run || !clean || (identified && requestId !== run.requestId)) return null;
  const id = supplementId ?? randomUUID();
  const previous = run.byId.get(id);
  if (previous) return previous.text === clean ? previous : null;
  const entry = { id, text: clean };
  rememberLimits(run, getRequestNetworkPolicy(clean));
  run.byId.set(id, entry);
  run.queued.push(entry);
  return entry;
}

export function takeSupplements(chatId) {
  const run = current(chatId, currentRequestContext());
  if (!run?.queued.length) return [];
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
