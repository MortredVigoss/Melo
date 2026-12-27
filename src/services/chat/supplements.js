import { TURN_LIMITS } from '../../../shared/agent/turnAccess.js';
// Supplements belong to one turn. HTTP acknowledgements and model reads can
// arrive after another turn has started, even in the same chat.
import { startGoal, amendGoal, remainingAmendmentChars } from '../../../shared/agent/goal.js';
import { turnAccessBinding, createTurnAccess, restrictTurn } from '../../runtime/turnAccess.js';
import { requestsPictureNow, imageBatchChange } from '../../../shared/agent/interpretation/parse.js';
import { imageAmendment } from '../../../shared/agent/imagePlan.js';
import { familyReading } from '../../../shared/agent/interpretation/reading.js';
import { amendmentLimits } from '../../../shared/agent/interpretation/limits.js';
import { randomUUID } from 'node:crypto';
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
  const queued = [], readings = new Map(), revisedPictures = new Map(), unread = new Set();
  // Without a reader, or after a new image request, only the model taking
  // the new message can settle the previous plan. Never guess from its words.
  const access = createTurnAccess({}, () => queued.some(row => !readings.has(row.id) || unread.has(row.id) ||
    batchDecision(run,row)));
  const run = { home, requestId, queued, used: [], byId: new Map(), readings, revisedPictures, unread, access,
    get restrictions() { return access.restrictions; } };
  run.review = startGoal(content, '', [{ role:'user', content }]);
  runs.set(chatId, [...(runs.get(chatId) || []), run]);
  return run;
}

function startReading(run, entry) {
  if (!run.read || run.readings.has(entry.id)) return;
  const earlier = [...run.byId.values()];
  const read = run.read;
  const reading = Promise.resolve().then(() => read(entry.text, earlier.slice(0, earlier.indexOf(entry))));
  // A limit holds from the moment it is known, also for a tool that is running.
  run.readings.set(entry.id, run.access.trackReading(reading.catch(() =>
    ({ ok: false, modes: { restrictions: 'model' } })).then(value => {
    if (!familyReading(value, 'restrictions')) run.unread.add(entry.id);
    const decision=familyReading(value, 'authorization');
    if (requestsPictureNow(decision)) run.revisedPictures.set(entry.id,decision);
    run.access.restrict(amendmentLimits(value));
    return value;
  })));
}

/** Have every supplement of this turn read for what it forbids and asks for. `read(text, earlier)` never rejects. */
export function readSupplements(chatId, context, read) {
  const run = current(chatId, context);
  if (!run) return;
  run.read = read;
  for (const entry of run.queued) startReading(run, entry);
}

function batchDecision(run,entry) {
  // Narrowing a batch need not request another image. Check these constraints
  // even when the reader correctly returns no new requested effect.
  if (run.picturePlan) {
    const constraint=imageAmendment(entry.text,run.picturePlan);
    if (constraint) return constraint==='IMAGE_PLAN_CHANGED'?'changed':constraint;
  }
  return imageBatchChange(run.revisedPictures.get(entry.id),run.grouping);
}

export function bindImageBatch(chatId,context,task,attachments,order) {
  const run=current(chatId,context);
  if(!run)return;
  run.grouping=task.action==='edit'?(task.separately?'each':'together'):null;
  const ids=attachments.filter(row=>row.kind==='image').map(row=>row.id);
  run.picturePlan={ids,order:order??ids,grouping:task.separately?'separate':'combine',count:task.count};
  return ()=>run.queued.some(entry=>batchDecision(run,entry)==='changed');
}

/** Wait until everything the user has added so far is read, so its limits hold before work that costs something starts. */
export async function settleSupplementReadings(chatId, context) {
  const run = current(chatId, context);
  for (let pending; (pending = run?.access.pending);) await pending;
}

// The prompt authorizes only the unknowns already visible when it opened.
// Newer supplements and changed image plans still belong to the next decision.
export function captureUnreadSupplements(chatId, context) {
  const run = current(chatId, context);
  const asked = [...(run?.unread || [])];
  return () => { for (const id of asked) run.unread.delete(id); };
}

/** The readings of these entries, in their order. Undefined where nobody reads them separately. */
export const supplementReadings = (chatId, entries, context) => Promise.all(entries.map(entry => current(chatId, context)?.readings.get(entry.id)));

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
  run.byId.set(id, entry);
  run.queued.push(entry);
  // Nobody has read this yet, and it may forbid what is being fetched. The model opens the link itself once it has read both.
  run.access.stopReadingAhead();
  startReading(run, entry);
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
    // A question about media is no limit the user set: any message that asks for none carries it.
    requiresReview: !!run?.requiresReview || !!run?.access.awaitingMessage() || !!run?.access.reading || TURN_LIMITS.some(key => key !== 'mediaUnconfirmed' && limits?.[key] === true),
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
