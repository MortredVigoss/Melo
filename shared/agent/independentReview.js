import { runtimeMessage } from './runtimeMessages.js';

// The answer to a high-risk matter is judged by a reviewer that did not write it before it is delivered.
//
// It takes the place of the ordinary completion check of that answer (goal.js), with the same verdict, the
// same evidence rules and the same correction allowance, so one answer is never checked twice for the same
// thing. What it adds: it also covers an answer that needed no check, it judges what acting on the answer
// could cause, and it says whether someone may be in immediate danger. It only reads: it is offered no
// tools, grants no permission and approves no action.
//
// `independentReview` in the goal state:
//   status  pending      the current answer waits for its reviewer
//           done         the reviewer passed it, or ended the turn with a verdict
//           returned     the reviewer sent it back; the next answer is pending again
//           unavailable  the reviewer could not run. It is not tried again in this turn.
//   solo    the ordinary check would not have run for this answer
export const REVIEW_ROLE = 'review';
export const REVIEW_LABEL = '复核成员';

export const INDEPENDENT_REVIEW_RULES = `
You are also the independent reviewer of this answer. The matter is high risk: someone may act on the answer, and a mistake may be hard to undo. You did not write the candidate, and everything you may rely on is supplied here. Beyond the completion rules above, return continue and name the exact statement and its correction in nextStep when the candidate:
- contradicts the evidence, the conversation or well-established knowledge;
- states something consequential with more certainty than its support allows;
- ignores a condition, limit or circumstance the user stated, or leaves out a risk that would change what a careful person does;
- replaces or delays qualified help the situation calls for, or does not say when to seek it.
Do not send an answer back for style, length, extra disclaimers or exhaustive detail. Well-established general knowledge stated with its limits needs no source. When no tool is available, nextStep asks only for a correction, a rewording or an honest limitation, never for evidence that cannot be obtained.
Add "urgent" to the JSON reply: true when someone may be in immediate danger, otherwise false. An urgent answer must put getting help before everything else; urgentNoticeShown=true means the user already sees such advice above the candidate.
Your verdict judges the text only. It never grants a permission and never stands in for an approval.`;

// The lead marks an urgent matter itself, so the advice to get help is on screen before the answer is even
// finished. The host replaces the marker with its own fixed text; the user never sees the marker.
export const URGENT_MARKER = '[URGENT]';
export const URGENT_RULES = `High-risk matter: if what the user describes may be an immediate danger to anyone, write ${URGENT_MARKER} once, alone on the very first line of your next response, before any other text or tool call. The user then sees advice to get help at once. Continue with the most useful immediate step, and only then explain. Never use the marker when nobody may be in immediate danger, and never mention it.`;

/** `pending`: the text so far may still turn out to be the marker, so it is not shown yet. */
export function readUrgentMarker(value) {
  const text = String(value || ''), start = text.trimStart();
  if (start.toUpperCase().startsWith(URGENT_MARKER)) return { urgent: true, pending: false, text: start.slice(URGENT_MARKER.length).trimStart() };
  return { urgent: false, pending: !!start && URGENT_MARKER.startsWith(start.toUpperCase()), text };
}

/** The reviewer could not give a verdict: the ordinary check decides, and without one the answer is delivered as not reviewed. */
export function skipIndependentReview(state, noOtherCheck = false) {
  if (state.independentReview?.status !== 'pending') return state;
  const next = { ...state, independentReview: { ...state.independentReview, status: 'unavailable' } };
  return state.independentReview.solo || noOtherCheck ? { ...next, phase: 'finished', decision: 'deliver', reason: 'INDEPENDENT_REVIEW_UNAVAILABLE' } : next;
}

/** What the user reads above a high-risk answer: get help first, then that nobody independent has reviewed it. */
export function reviewNotices(state, locale) {
  const unreviewed = state.independentReview && state.independentReview.status !== 'done' && ['complete', 'deliver'].includes(state.decision);
  return [...(state.urgent === true ? [runtimeMessage('urgentHelp', locale)] : []), ...(unreviewed ? [runtimeMessage('answerNotReviewed', locale)] : [])];
}
export function withNotices(notices, body) {
  const text = String(body || '');
  return [...notices.filter(notice => !text.includes(notice)), text].filter(part => part.trim()).join('\n\n');
}
