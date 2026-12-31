import { updateTaskEvaluation, countMissed, taskProgressResult, taskEvaluationSummary, taskEvaluationSnapshot } from './taskEvaluation.js';
import { executionRecord } from './evidence.js';
import { familyReading } from './interpretation/reading.js';
import { requestedDelivery } from './interpretation/delivery.js';
import { playbackGoalReceipt } from './media/playback.js';
import { resolvedRequestGoal } from './search.js';
import { goalReviewOf } from './goalReview.js';
import { AGENT_LOOP_CONTRACT } from './loopContract.js';
import { answerNotes, applyReview, reviewRequest, skipIndependentReview, withNotices, sentBack } from './independentReview.js';
import { resolveReplyLocale } from './locale.js';
import { settleOpenClaim } from './openClaim.js';
import { runtimeMessage } from './runtimeMessages.js';

// The goal of one turn and how it ends, shared by all Hosts.
//
// The Agent that did the work decides that it is finished: it read the pages, it holds the tools and it
// knows what it already tried. Nobody without its material judges its answer afterwards. Until 2026-12-26
// every answer went to a second model request that saw 16 000 characters of excerpts and no tools; it
// reported what it had not been shown as missing, and the answer was withheld (docs/answer-delivery-20261226.md).
//
// Before an answer is delivered the host asks the Agent to go on, at most once for each reason, when the
// Agent itself says that something is open, when its own ledger has gaps, or when something was to be done
// and no tool tried it. An answer whose own last line says that a mistake in it could do serious harm
// ([HIGH RISK: ...], openClaim.js) also goes to an independent reviewer. Whatever comes of either, the
// written answer is delivered; what is unsettled is added to it, never put in its place.
export const GOAL_LIMITS = Object.freeze({ corrections: 1, goalChars: 12000, answerChars: 24000 });
const text = (value, max = 1200) => typeof value === 'string' ? value.slice(0, max) : '';

// Detached goals may come from a compacted excerpt, so keep the portable
// limits unless the original user message is present. Then allow the host's
// context admission to decide whether it can fit the FULL check, up to a
// finite per-field safety cap.
const FULL_REVIEW_CHARS = 96000;
const fullSource = (messages, goal) => !!goal && Array.isArray(messages) &&
  messages.at(-1)?.role === 'user' && messages.at(-1).content === goal;
function goalLimit(state) {
  // Older serialized goals have no capacity field. Never slice away
  // already retained input when resuming such a turn.
  if (state.goalLimit === undefined) return Math.min(FULL_REVIEW_CHARS, Math.max(GOAL_LIMITS.goalChars,
    [state.original, ...(state.amendments || [])].join('\n').length));
  return state.fullSource && state.goalLimit === FULL_REVIEW_CHARS ? FULL_REVIEW_CHARS : GOAL_LIMITS.goalChars;
}
const MAX_AMENDMENTS = 8;
export function remainingAmendmentChars(state) {
  if (state.goalTruncated || state.amendments.length >= MAX_AMENDMENTS) return 0;
  return Math.max(0, Math.min(AGENT_LOOP_CONTRACT.supplement.maxChars, goalLimit(state) - goalText(state).length - 1));
}

/** `interpretation` is the reading of the turn that sets this goal, when the host has one. */
export function startGoal(goal, id = '', messages = [], interpretation = null) {
  goal = resolvedRequestGoal(goal, messages, interpretation);
  const delivery = requestedDelivery(interpretation, goal);
  const complete = fullSource(messages, goal);
  // A reading that is asked about the risk may see it before the Agent has written anything.
  const highRisk = familyReading(interpretation, 'intent')?.risk === 'high';
  const limit = complete ? FULL_REVIEW_CHARS : GOAL_LIMITS.goalChars;
  return { version: 1, ...(highRisk ? { highRisk } : {}), ...(delivery ? { delivery } : {}), fullSource: complete, goalLimit: limit, id: text(id, 256), original: text(goal, limit), goalTruncated: String(goal || '').length > limit, amendments: [], revision: 1, phase: 'working', corrections: 0, requirements: [], decision: null, reason: '', candidate: '' };
}

// An amendment was not part of the interpreted message. Until it is read as well, what was read no longer covers the goal.
const isRead = state => state.revision === (state.readRevision ?? 1);
export const goalDelivery = state => state && isRead(state) && state.delivery || null;
/** What the turn did, held against what was asked for and what its answer says was done. */
export const goalRecord = (state, observations) => executionRecord(observations, goalDelivery(state), state?.doneClaim);

/** The state after an amendment that was read too: what either message asks for. A part that was read for only one of them is dropped. */
function amendedReading(state, amendment, interpretation) {
  if (interpretation?.ok !== true || interpretation.text !== amendment.trim()) return state;
  const { delivery, ...rest } = state;
  // The lead may not repeat a risk marker. A risk already read on either
  // message belongs to this turn, even if later amendments are ordinary.
  const highRisk = familyReading(interpretation, 'intent')?.risk === 'high';
  const next = { ...rest, ...(highRisk && !rest.highRisk ? { highRisk } : {}), readRevision: state.revision + 1 };
  const added = isRead(state) && delivery ? requestedDelivery(interpretation, interpretation.text) : null;
  return added ? { ...next, delivery: { requested: [...new Set([...delivery.requested, ...added.requested])] } } : next;
}

export function goalText(state) {
  return [state.original, ...(state.amendments || [])].join('\n').slice(0, goalLimit(state));
}

/** `interpretation` is the reading of the amendment, when the host has one. */
export function amendGoal(state, amendment, interpretation = null) {
  if (typeof amendment !== 'string' || !amendment.trim()) return state;
  state = amendedReading(state, amendment, interpretation);
  // An answer that was written before the amendment is superseded, also while it still waits for its
  // reviewer: passing it would close the turn, and the amendment would be recorded as used although no
  // answer ever saw it. The turn goes back to work instead, and what the reviewer said was about the old answer.
  const { questionOptions, ...updated } = state;
  return { ...updated, ...(state.phase === 'checking' ? { phase: 'working' } : {}), ...(state.independentReview?.doubts ? { independentReview: { status: 'pending', inherited: true, doubts: state.independentReview.doubts } } : {}), revision: state.revision + 1, ...(state.evaluation ? { evaluation: { ...state.evaluation, stale: true } } : {}), goalTruncated: amendment.length > remainingAmendmentChars(state),
    amendments: [...state.amendments, text(amendment, AGENT_LOOP_CONTRACT.supplement.maxChars)].slice(-MAX_AMENDMENTS), requirements: [], decision: null, reason: '', candidate: '', doneClaim: undefined, asked: undefined };
}

// The ledger keeps up to 32 page excerpts (38 000 characters) so that the task_progress result can tell the
// model what it may cite. They are the observations again: sending them with every check as well, and saving
// them in every receipt, doubled the check prompt and grew the stored conversation for nothing.
const ledgerView = evaluation => { if (!evaluation) return evaluation; const { availableEvidence, ...view } = evaluation; return view; };
export function goalSnapshot(state) {
  if (!state) return undefined;
  const { candidate, phase, feedback, availableTools, context, reviewReused, asked, questionOptions, ...snapshot } = state;
  return snapshot.evaluation ? { ...snapshot, evaluation: ledgerView(snapshot.evaluation) } : snapshot;
}

/**
 * The finish of a turn that did nothing but phone steps, checked by the host against the screen. The proof
 * says that the text the model named was on the screen of the app it named, read again at that moment; it
 * does not say that this is all the user asked for. So it is a proof only while the turn used nothing else,
 * no later step followed the finish and the goal was not amended.
 */
export function shownGoalReceipt(goal, observations = []) {
  const rows = observations.filter(row => row?.type === 'tool');
  const row = rows.at(-1);
  const proof = row?.nativeCompletion;
  if (!rows.length || rows.some(each => !['phone_action', 'phone_workflow', 'run_workflow'].includes(each.name) || each.nativeAction === 'shell')) return null;
  if (row.ok !== true || row.executed !== true || row.nativeAction !== 'finish' || proof?.version !== 1 || proof.predicate !== 'screen.shows' || proof.goal !== goal || proof.checked !== true ||
      proof.source !== 'ui_tree' || !proof.packageName || !proof.screenId || !proof.text || !row.id) return null;
  return { text: goal, kind: 'external_effect', status: 'met', evidenceIds: [row.id] };
}

/** The proof of a finish that the host checked on the device itself, or null. */
function deviceProof(goal, observations) {
  const played = playbackGoalReceipt(goal, observations);
  if (played) return { requirement: played, nativeProof: 'media.playing', explanation: 'Native playback state supports the complete request.' };
  const shown = shownGoalReceipt(goal, observations);
  return shown ? { requirement: shown, nativeProof: 'screen.shows', explanation: 'The phone showed the stated result when the host checked the finish.' } : null;
}

// Why the Agent is asked to go on instead of ending the turn here. Each reason comes from the Agent's own
// statement or from the receipts of its tools, and each is used once: asked again, the Agent has nothing
// new to go by, and its answer is delivered as it stands.
function unfinished(state, record) {
  const asked = state.asked || {};
  if (!state.availableTools.length) return null;
  if (record.unperformed && !asked.action) return { asked: 'action', explanation: state.doneClaim || 'No tool has carried out what the user asked for.',
    feedback: `${state.doneClaim ? `Your answer says that this was done: ${JSON.stringify(state.doneClaim)}. No tool has done it in this turn. If it was done before this turn, do not repeat it and leave out the [DONE] line. Otherwise carry` : 'No tool has carried out what the user asked for. Carry'} it out with an authorized tool. If the answer itself is the result, or nothing has to be or can be done, say so plainly.` };
  // The Agent looks things up itself before it leaves a point open. Once it has done so its word stands: sent
  // back all the same, it searched for another 40 seconds in each of three questions and found nothing
  // (2026-12-26). It is reminded once only when it has not looked anything up and nothing it tried has failed.
  if (state.openClaim && !asked.claim && !record.pursued) return { asked: 'claim', explanation: state.openClaim,
    feedback: `You marked this as not settled: ${JSON.stringify(state.openClaim)}. You have not looked it up yet. Settle it now if a tool can. If it cannot be settled, end the answer with the same marker line.` };
  // The user named a number and the Agent found fewer that fit. One it found counts although a detail of it could
  // not be verified: sent back for two prices behind a login, it dropped two of three concerts from its answer
  // (2026-12-26). Any other target of the ledger is a proposal of the host, which the Agent has seen with every
  // update: how many are enough is then for the Agent to say.
  const ledger = state.evaluation?.stale ? null : taskEvaluationSummary(state.evaluation);
  if (countMissed(ledger) && !asked.ledger) return { asked: 'ledger', explanation: ledger.gaps.join('; ').slice(0, 600),
    feedback: `The user asked for ${ledger.explicitTarget}; your task_progress ledger holds ${ledger.found} that fit. Look for the missing ones, or say plainly how many are missing and why.` };
  return null;
}

/**
 * An answer may read as if something had happened that no tool carried out. This is what the host's own
 * record says about that; goalReply puts it after the answer.
 */
export function withRecord({ unperformed, ...state }, observations, record = goalRecord(state, observations)) {
  if (record.uncertain) return { ...state, unperformed:'uncertain' };
  if (record.partly && (record.changes.length || state.doneClaim)) return { ...state, unperformed:'partial' };
  if (deviceProof(goalText(state), observations)) return state;
  // Keep the refusal visible even if a separate read satisfied the goal.
  if (!record.unperformed && !record.unsuccessful && !record.preflightRefusal) return state;
  return { ...state, unperformed: record.unperformed ? 'untried' : 'unsuccessful' };
}

/**
 * The Agent has written an answer and calls no more tools. The state that comes back says what the host
 * does next: `working` gives `feedback` to the Agent, `checking` asks the independent reviewer, `finished`
 * delivers the answer. `reviewer: false`: a member hands its answer over, and whoever delivers it decides.
 * `member`: the goal state of the member that wrote this answer. What it could not settle, after it had gone
 * on about it itself, and the risk it named hold for the answer.
 */
export function goalCandidate(state, { reply = '', observations = [], tools = [], context = state.context || {}, reviewer = true, member = null, questionOptions = null } = {}) {
  const { feedback, reviewReused, openClaim, doneClaim, nativeProof, unperformed, context: earlierContext, questionOptions: previousOptions, ...current } = state;
  const previous = state.candidate, answer = String(reply || ''), goal = goalText(state);
  const said = settleOpenClaim(answer), memberClaim = text(member?.openClaim, 600), claim = said.claim || memberClaim;
  // Once an answer of this turn named a serious matter, leaving the line out of the next one does not end it.
  const risk = said.risk || member?.highRisk || state.highRisk;
  const next = { ...current, ...(said.urgent || member?.urgent ? { urgent: true } : {}), ...(risk ? { highRisk: risk } : {}), ...(memberClaim ? { asked: { ...state.asked, claim: true } } : {}), ...(claim ? { openClaim: claim } : {}), ...(said.done ? { doneClaim: said.done } : {}), decision: null, reason: '', explanation: '', requirements: [],
    ...(questionOptions ? { questionOptions } : {}),
    candidate: text(answer, state.fullSource || risk || said.urgent || member?.urgent || state.urgent || state.independentReview ? FULL_REVIEW_CHARS : GOAL_LIMITS.answerChars),
    context: { messages: (Array.isArray(context?.messages) ? context.messages : []).slice(-8).map(row => ({ role: text(row.role, 32), content: text(row.content, 1200) })) },
    availableTools: [...new Set((Array.isArray(tools) ? tools : []).filter(name => typeof name === 'string'))].slice(0, 256) };
  const finish = (written, fields) => ({ ...written, phase: 'finished', decision: 'deliver', reason: 'ANSWER_DELIVERED', ...fields });
  const proof = !questionOptions && deviceProof(goal, observations);
  const review = state.independentReview, wanted = reviewer && Boolean(risk || next.urgent);
  if (proof && !wanted && !review) return finish(next, { decision: 'complete', reason: 'GOAL_DELIVERY_SUPPORTED', requirements: [proof.requirement], nativeProof: proof.nativeProof, explanation: proof.explanation });
  const record = goalRecord(next, observations);
  const gap = proof || questionOptions ? null : unfinished(next, record);
  if (gap) return { ...next, phase: 'working', decision: 'continue', reason: 'GOAL_INCOMPLETE', reviewReused: true, asked: { ...next.asked, [gap.asked]: true }, explanation: gap.explanation, feedback: sentBack(gap.feedback) };
  const settled = questionOptions && !next.doneClaim ? next : withRecord(next, observations, record);
  if (!wanted && !review || review?.status === 'unavailable') return finish(settled);
  // Never grant a whole-answer verdict to a clipped request or answer. A
  // host can still deliver its original text, with a visible review notice.
  if (next.candidate !== answer || next.goalTruncated) return skipIndependentReview({ ...settled, independentReview: { ...review, status: 'pending' } });
  // A replaced choice may change the decision even when the prose is unchanged.
  if (review?.status === 'returned' && next.candidate === previous && JSON.stringify(questionOptions || null) === JSON.stringify(previousOptions || null)) return finish(settled, { reason: 'INDEPENDENT_REVIEW_DOUBTS', independentReview: { status: 'done', doubts: review.doubts } });
  return { ...settled, phase: 'checking', independentReview: { ...review, status: 'pending' } };
}

/** What the independent reviewer reads. `tokens` is how much page text the host's model can take. */
export function goalReviewRequest(state, observations = [], tokens) {
  return reviewRequest(state, goalText(state), observations, tokens);
}

/** The state after the reviewer's reply. A reply that is no verdict is no review: the answer is delivered with a note. */
export function reviewGoal(state, raw) {
  if (state.independentReview?.status !== 'pending') return stopGoal(state);
  return questionResult(applyReview(state, raw, GOAL_LIMITS.corrections));
}

/**
 * The turn ends with the answer that is written: no reviewer could read it, or the request that was to go on
 * with it failed. A reviewer that had sent it back keeps its objections.
 */
export function stopGoal(state, observations) {
  const stopped = skipIndependentReview(state), settled = { ...(observations ? withRecord(stopped, observations) : stopped), phase: 'finished' };
  if (settled.independentReview?.status === 'returned') return { ...settled, decision: 'deliver', reason: 'INDEPENDENT_REVIEW_DOUBTS', independentReview: { status: 'done', doubts: settled.independentReview.doubts } };
  return questionResult(['complete', 'deliver'].includes(settled.decision) ? settled : { ...settled, decision: 'deliver', reason: 'ANSWER_DELIVERED' });
}

// A member may only increase the review requirement. A previous review
// is never an approval of this turn. Recheck the complete new proposal,
// supplying unresolved objections only when the host restored their scope.
export function inheritRisk(state, member, reply = '') {
  const said = settleOpenClaim(reply);
  const doubts = member?.independentReview?.doubts;
  if (!said.risk && !said.urgent && !member?.highRisk && !member?.urgent && !doubts?.length) return state;
  const next = { ...state, highRisk: true, ...(said.urgent || member?.urgent ? { urgent: true } : {}) };
  if (Array.isArray(doubts) && doubts.length) next.independentReview = { status: 'pending', inherited: true,
    doubts: [...(state.independentReview?.doubts || []), ...doubts].slice(0, 8) };
  return next;
}

// A question needs a different delivery receipt but it is still user-facing
// content. Review its prose AND options before the host publishes either.
function questionResult(state) {
  return state.questionOptions && state.phase === 'finished' ? { ...state, reason: 'USER_QUESTION' } : state;
}
export function askedGoal(state, reply = '', observations = [], choices) {
  return questionResult(goalCandidate(state, { reply, observations, questionOptions: choices?.options || [] }));
}

/**
 * The text the user gets: the answer as it was written, with what the host knows about it. Help in an
 * emergency comes first; everything else follows the answer. Every answer of every host leaves through here, once.
 */
export function goalReply(state, reply = '', locale) {
  const language = locale || resolveReplyLocale({ text: goalText(state) });
  const { text: answer, claim } = settleOpenClaim(reply);
  if (!answer && !claim) return answer;
  const notice = { unsuccessful:'actionUnsuccessful', uncertain:'actionUncertain', partial:'actionPartial', untried:'actionNotPerformed' }[state.unperformed];
  const notes = [...(claim ? [runtimeMessage('openClaim', language, { claim })] : []), ...(notice && state.phase === 'finished' ? [runtimeMessage(notice, language)] : []), ...answerNotes(state, language),
    // Written at a limit from what was read so far: the work can go on where it stopped.
    ...(state.limitDelivery === true && !state.answerWritten ? [runtimeMessage('deliveryContinue', language)] : [])];
  return withNotices(state.urgent === true ? [runtimeMessage('urgentHelp', language)] : [], answer, notes);
}

export function goalOperation({ action, state, member, choices, goal, messages, id, interpretation, amendment, candidate, observations, response, progress, resourceUse, evaluationMode, reply, locale } = {}) {
  if (action === 'start') return startGoal(goal, id, messages, interpretation);
  if (!state || state.version !== 1) throw new Error('Unknown goal state');
  if (action === 'reply') return goalReply(state, reply, locale);
  if (action === 'progress') return { ...state, evaluation: updateTaskEvaluation(state.evaluation, progress, { goal: goalText(state), revision: state.revision, observations, resourceUse, mode: evaluationMode }) };
  if (action === 'progressResult') return taskProgressResult(state.evaluation);
  // Read-only task-space view (plan C); never changes the goal state.
  if (action === 'progressSnapshot') return taskEvaluationSnapshot(state.evaluation);
  // Read-only view of what the host or the reviewer decided about the last answer.
  if (action === 'reviewSnapshot') return goalReviewOf(state, GOAL_LIMITS.corrections);
  if (action === 'amend') return amendGoal(state, amendment, interpretation);
  if (action === 'candidate') return goalCandidate(state, { ...candidate, observations });
  if (action === 'request') return goalReviewRequest(state, observations);
  if (action === 'review') return reviewGoal(state, response);
  if (action === 'snapshot') return goalSnapshot(state);
  if (action === 'stop') return stopGoal(state, observations);
  if (action === 'ask') return askedGoal(state, reply, observations, choices);
  if (action === 'inheritRisk') return inheritRisk(state, member, reply);
  if (action === 'urgent') return { ...state, urgent: true };
  throw new Error('Unknown goal operation');
}
