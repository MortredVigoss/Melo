// Supplements belong to one turn. HTTP acknowledgements and model reads can
// arrive after another turn has started, even in the same chat.
import { randomUUID } from 'node:crypto';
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

export function beginSupplements(chatId, { home, requestId } = {}) {
  if (!chatId) return null;
  const run = { home, requestId, queued: [], used: [], byId: new Map() };
  runs.set(chatId, [...(runs.get(chatId) || []), run]);
  return run;
}

export function addSupplement(chatId, text, { requestId, supplementId, afterId, home = currentRequestContext()?.home } = {}) {
  // Only unbound, in-process turns may omit ids. A stale HTTP client must
  // never target the currently running turn by chatId alone.
  const identified = requestId !== undefined || supplementId !== undefined;
  if (identified && (!validId(requestId) || !validId(supplementId))) return null;
  const run = current(chatId, { home, requestId });
  if (typeof text !== 'string' || text.length > supplementLimit) return null;
  const clean = text.trim();
  if (!run || !clean || requestId !== run.requestId) return null;
  const id = supplementId ?? randomUUID();
  // Arrival order is not submission order. A successor cannot be consumed
  // before its predecessor. A gap returns 409 and is settled by the sender
  // in the original order, including when both POSTs arrive after done.
  if (afterId !== undefined && (!validId(afterId) || afterId === id || !run.byId.has(afterId))) return null;
  const previous = run.byId.get(id);
  if (previous) return previous.text === clean ? previous : null;
  const entry = { id, text: clean };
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
