// The delivery check as the task space shows it (review 2026-11-07): what the
// checker decided, each requirement it checked, and the evidence ids it cited.
// A task without a contract (a single fact, a calculation, an action) has no
// evaluation ledger, so this is the only structured record of how its answer
// was approved. Bounded, display-only and never sent to a model.
//
// Kept free of imports so the phone scene bundle can carry it.

// Shared by the checker, the final receipt and the task view. The window
// must hold a full admitted batch. The contract test checks the wire limit
// without importing the execution engine into the standalone phone scene.
export const GOAL_REVIEW_LIMITS = Object.freeze({ requirements: 12, text: 160, evidence: 32, id: 256, explanation: 240 });
const GOAL_REVIEW_DECISIONS = Object.freeze(['complete', 'deliver', 'continue', 'needs_user', 'partial']);
const GOAL_REQUIREMENT_KINDS = Object.freeze(['response', 'context', 'constraint', 'external_fact', 'external_effect']);
const GOAL_REQUIREMENT_STATES = Object.freeze(['met', 'missing', 'unavailable']);

const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : null;
const clip = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const whole = (value, max) => Number.isInteger(value) && value >= 0 ? Math.min(value, max) : 0;

/** Re-checks a review read from a record; anything malformed becomes null, never an error. */
export function normalizeGoalReview(raw) {
  try { return normalized(raw); } catch { return null; }
}
function normalized(raw) {
  const review = object(raw);
  if (!review || review.v !== 1 || !GOAL_REVIEW_DECISIONS.includes(review.decision)) return null;
  const L = GOAL_REVIEW_LIMITS, rows = Array.isArray(review.requirements) ? review.requirements : [];
  const requirements = rows.slice(0, L.requirements).map(object).filter(Boolean).map(row => ({
    text: clip(row.text, L.text),
    kind: GOAL_REQUIREMENT_KINDS.includes(row.kind) ? row.kind : 'external_fact',
    status: GOAL_REQUIREMENT_STATES.includes(row.status) ? row.status : 'missing',
    evidenceIds: (Array.isArray(row.evidenceIds) ? row.evidenceIds : []).filter(id => typeof id === 'string' && id.trim()).slice(0, L.evidence).map(id => id.trim().slice(0, L.id)),
  })).filter(row => row.text);
  return {
    v: 1,
    decision: review.decision,
    reason: typeof review.reason === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(review.reason) ? review.reason : '',
    corrections: whole(review.corrections, 99),
    correctionLimit: whole(review.correctionLimit, 99),
    explanation: clip(review.explanation, L.explanation),
    // A reviewer that did not write the answer gave this verdict.
    ...(review.independent === true ? { independent: true } : {}),
    requirements,
    omitted: whole(review.omitted, 999) + Math.max(0, rows.length - L.requirements),
  };
}

/** The view of a reviewed goal state (shared/agent/goal.js reviewGoal); read-only. */
export function goalReviewOf(state, correctionLimit = 0) {
  const goal = object(state);
  if (!goal) return null;
  return normalizeGoalReview({ v: 1, decision: goal.decision,
    reason: goal.independentReview?.status === 'unavailable' ? 'INDEPENDENT_REVIEW_UNAVAILABLE' : goal.reason, corrections: goal.corrections, correctionLimit,
    explanation: goal.explanation, requirements: goal.requirements, independent: ['done', 'returned'].includes(goal.independentReview?.status) });
}

/** Counts the gate shows: requirements met, missing, unavailable, and cited evidence. */
export function goalReviewTally(review) {
  const rows = review?.requirements || [];
  const count = status => rows.filter(row => row.status === status).length;
  // Restored records can disagree with their headline. Do not show "passed"
  // beside an unresolved item, or an external result with no receipt.
  const passed = ['complete', 'deliver'].includes(review?.decision) && review.reason !== 'INDEPENDENT_REVIEW_UNAVAILABLE' &&
    rows.every(row => row.status === 'met' && (!['external_fact', 'external_effect'].includes(row.kind) || row.evidenceIds?.length));
  return { total: rows.length, met: count('met'), missing: count('missing'), unavailable: count('unavailable'),
    evidence: new Set(rows.flatMap(row => row.evidenceIds)).size, passed };
}
