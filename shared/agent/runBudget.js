import { normalizeLocale } from './locale.js';
// Run-level budget (2026-10-17 design audit T3 / option C1).
//
// Before this module a turn only had per-iteration limits (10 tool
// iterations, a 600 s provider timeout, a 60 s tool timeout, a member
// timeoutMs) — ten slow tool rounds could keep one turn alive for well over
// an hour and there was no cap on total input tokens. The budget hangs on
// the request context (runtime/requestContext.js) and is consulted at every
// exit that spends time or tokens: the chat loop's model call, synchronous
// compaction (it goes through the same createReply wrapper), the tool
// executor, and member/skill sub-loops, which receive a narrowed child whose
// usage propagates back to the parent.
//
// Pure module: no imports from services/state/http; the clock is injectable.
// Defaults, reason words and the reply text come from the shared agent-loop
// contract (shared/protocol/agent-loop.json) — the iPhone loop uses the same.

import { AGENT_LOOP_CONTRACT, fillTemplate } from './loopContract.js';

const BUDGET = AGENT_LOOP_CONTRACT.budget;
const DELIVERY = AGENT_LOOP_CONTRACT.delivery;

// Derive the check from the reserved draft so serialized budgets need no new
// fields. Unnarrowed pools retain the contract's exact draft and check sizes.
function checkTokens(draft) {
  return Math.floor(draft * DELIVERY.checkOutputTokens / DELIVERY.outputTokens);
}

function heldTokens(reserve) {
  return reserve ? reserve.inputTokens + reserve.outputTokens + checkTokens(reserve.outputTokens) : 0;
}

export const DEFAULT_RUN_DEADLINE_MS = BUDGET.deadlineMs;
export const DEFAULT_RUN_MAX_INPUT_TOKENS = BUDGET.maxInputTokens;
export const DEFAULT_RUN_MAX_TOOL_CALLS = BUDGET.maxToolCalls;
export const DEFAULT_REQUEST_TIMEOUT_CAP_MS = BUDGET.requestTimeoutCapMs;

export const BUDGET_EXHAUSTED = BUDGET.code;

const REASON_TEXT = Object.freeze({ ...BUDGET.reasonText });

function positiveInt(value) {
  if (value === undefined || value === null || value === '') return null;
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
}

function clockOf(now) {
  if (typeof now === 'function') return now;
  if (Number.isFinite(now)) return () => now;
  return Date.now;
}

/**
 * Create a run budget.
 *
 * @param {Object} [options]
 * @param {Object} [options.env]        env bag (MELO_RUN_DEADLINE_MS / MELO_RUN_MAX_INPUT_TOKENS / MELO_RUN_MAX_TOOL_CALLS)
 * @param {Function|number} [options.now] clock; tests pass a virtual one
 * @param {Object} [options.overrides]  { deadlineMs, deadlineAt, maxInputTokens, maxToolCalls } — win over env
 */
export function createRunBudget({ env = {}, now, overrides = {} } = {}) {
  const clock = clockOf(now);
  const startedAt = clock();
  const deadlineMs = positiveInt(overrides.deadlineMs) ?? positiveInt(env?.MELO_RUN_DEADLINE_MS) ?? DEFAULT_RUN_DEADLINE_MS;
  const deadlineAt = positiveInt(overrides.deadlineAt) ?? startedAt + deadlineMs;
  return {
    startedAt,
    deadlineAt,
    ...(positiveInt(overrides.maxTotalTokens) ? { maxTotalTokens: positiveInt(overrides.maxTotalTokens) } : {}),
    maxInputTokens: positiveInt(overrides.maxInputTokens) ?? positiveInt(env?.MELO_RUN_MAX_INPUT_TOKENS) ?? DEFAULT_RUN_MAX_INPUT_TOKENS,
    maxToolCalls: positiveInt(overrides.maxToolCalls) ?? positiveInt(env?.MELO_RUN_MAX_TOOL_CALLS) ?? DEFAULT_RUN_MAX_TOOL_CALLS,
    used: { inputTokens: 0, toolCalls: 0, providerCalls: 0 },
    parent: null,
    now: clock,
  };
}

function currentTime(budget, now) {
  if (Number.isFinite(now)) return now;
  if (typeof now === 'function') return now();
  return budget?.now ? budget.now() : Date.now();
}

/**
 * Re-base an untouched budget to "now": a turn can sit in the chat queue
 * behind another turn, and its context (hence budget) was created when the
 * HTTP request arrived. Once anything has been spent the budget is left alone.
 */
export function armBudget(budget, now) {
  if (!budget || budget.parent) return budget;
  const { inputTokens, toolCalls, providerCalls } = budget.used;
  if (inputTokens || toolCalls || providerCalls || budget.pendingInput || budget.pendingOutput || budget.modelClaims) return budget;
  const time = currentTime(budget, now);
  budget.deadlineAt = time + (budget.deadlineAt - budget.startedAt);
  budget.startedAt = time;
  return budget;
}

/** Milliseconds left before the deadline (never negative); Infinity without a budget. */
export function remainingMs(budget, now) {
  if (!budget) return Infinity;
  return Math.max(0, budget.deadlineAt - currentTime(budget, now));
}

/** Provider request timeout: min(cap, remaining). Without a budget → cap. */
export function requestTimeoutMs(budget, { cap = DEFAULT_REQUEST_TIMEOUT_CAP_MS, now, phase = 'work' } = {}) {
  if (!budget) return cap;
  const left = phase === 'work' ? workRemainingMs(budget, now) : Math.min(remainingMs(budget, now), budget.parent ? workRemainingMs(budget.parent, now) : Infinity);
  return Math.max(0, Math.min(cap, left));
}

// The input allowance can discount cached reads. Total-token caps count
// provider volume, plus the full reservations of in-flight siblings.
const rawInput = budget => budget.used.rawInputTokens ?? budget.used.inputTokens;
const totalCommitted = budget => rawInput(budget) + (budget.used.outputTokens || 0)
  + (budget.pendingInput || 0) + (budget.pendingOutput || 0);

/** Add usage to the budget and every ancestor (members/skills count toward the parent). */
export function recordUsage(budget, { inputTokens = 0, rawInputTokens = inputTokens, outputTokens = 0, toolCalls = 0, providerCalls = 0 } = {}) {
  for (let node = budget; node; node = node.parent) {
    if (node.maxTotalTokens != null) {
      node.used.rawInputTokens = rawInput(node) + Math.max(0, Number(rawInputTokens) || 0, Number(inputTokens) || 0);
      node.used.outputTokens = (node.used.outputTokens || 0) + Math.max(0, Number(outputTokens) || 0);
    }
    node.used.inputTokens += Math.max(0, Number(inputTokens) || 0);
    node.used.toolCalls += Math.max(0, Number(toolCalls) || 0);
    node.used.providerCalls += Math.max(0, Number(providerCalls) || 0);
  }
  return budget;
}

/**
 * null when the run may continue, otherwise
 * { code:'BUDGET_EXHAUSTED', reason:'deadline'|'input-tokens'|'tool-calls', limit, used, reasonText }.
 * A child is also exhausted when any ancestor is (siblings share the parent's pool).
 */
export function budgetExhausted(budget, now, { phase = 'work', inputTokens = 0, outputTokens = 0, ignoreToolLimit = phase !== 'work' } = {}) {
  if (!budget) return null;
  const time = currentTime(budget, now);
  const build = (reason, limit, used) => ({ code: BUDGET_EXHAUSTED, reason, limit, used, reasonText: REASON_TEXT[reason],
    elapsedMs: Math.max(0, time - budget.startedAt), usage: { ...budget.used } });
  const reserve = phase === 'work' ? budget.delivery : null;
  const deadline = budget.deadlineAt - (reserve?.deadlineMs || 0);
  const tokenLimit = budget.maxInputTokens - (reserve?.inputTokens || 0);
  if (time >= deadline) return build('deadline', budget.deadlineAt - budget.startedAt, time - budget.startedAt);
  if (budget.used.inputTokens + (budget.pendingInput || 0) + inputTokens >= tokenLimit) return build('input-tokens', budget.maxInputTokens, budget.used.inputTokens);
  if (budget.maxTotalTokens != null) {
    const total = totalCommitted(budget) + inputTokens + outputTokens;
    const limit = budget.maxTotalTokens - heldTokens(reserve);
    if (total >= limit) return build('total-tokens', budget.maxTotalTokens, total);
  }
  if (!ignoreToolLimit && phase === 'work' && budget.used.toolCalls >= budget.maxToolCalls) return build('tool-calls', budget.maxToolCalls, budget.used.toolCalls);
  return budget.parent ? budgetExhausted(budget.parent, time, { inputTokens, outputTokens, ignoreToolLimit }) : null;
}

/**
 * Derive a child budget: each limit is min(child limit, parent remaining),
 * the deadline is shared (or earlier when the child asks for one), usage
 * starts at 0 but recordUsage on the child also lands on the parent.
 * Without a parent there is nothing to narrow → null.
 *
 * @param {Object|null} parent
 * @param {Object} [child] { deadlineMs, deadlineAt, maxInputTokens, maxToolCalls }
 */
export function narrowBudget(parent, child = {}) {
  if (!parent) return null;
  const startedAt = currentTime(parent);
  const candidates = [parent.deadlineAt - (parent.delivery?.deadlineMs || 0)];
  const childDeadlineMs = positiveInt(child.deadlineMs);
  if (childDeadlineMs) candidates.push(startedAt + childDeadlineMs);
  const childDeadlineAt = positiveInt(child.deadlineAt);
  if (childDeadlineAt) candidates.push(childDeadlineAt);
  const limit = (own, parentRemaining) => Math.max(0, Math.min(positiveInt(own) ?? Infinity, parentRemaining));
  return {
    startedAt,
    deadlineAt: Math.min(...candidates),
    ...((positiveInt(child.maxTotalTokens) || parent.maxTotalTokens != null) ? { maxTotalTokens: limit(child.maxTotalTokens, parent.maxTotalTokens == null ? Infinity : parent.maxTotalTokens - totalCommitted(parent) - heldTokens(parent.delivery)) } : {}),
    maxInputTokens: limit(child.maxInputTokens, parent.maxInputTokens - parent.used.inputTokens - (parent.pendingInput || 0) - (parent.delivery?.inputTokens || 0)),
    maxToolCalls: limit(child.maxToolCalls, parent.maxToolCalls - parent.used.toolCalls),
    used: { inputTokens: 0, toolCalls: 0, providerCalls: 0 },
    parent,
    now: parent.now,
  };
}

/**
 * Let a root budget grow to accommodate an explicit plan (bug audit T8): a
 * team plan's `maxMinutes` / `maxTokens` used to be silently capped by the
 * 20 min / 400k turn defaults, so members hit BUDGET_EXHAUSTED although the
 * user had configured a longer run. Only a top-level budget (no parent) can
 * be extended — a member/skill pool never widens beyond its parent. Each
 * limit becomes max(current remaining, requested); nothing ever shrinks.
 *
 * @returns {{ extended: boolean, deadline: boolean, inputTokens: boolean }}
 */
export function extendBudget(budget, { deadlineMs, maxInputTokens, maxToolCalls } = {}, now) {
  const result = { extended: false, deadline: false, inputTokens: false, toolCalls: false };
  if (!budget || budget.parent) return result;
  const time = currentTime(budget, now);
  const wantDeadline = positiveInt(deadlineMs);
  const targetDeadline = Math.min(time + (wantDeadline || 0), budget.hardDeadlineAt ?? Infinity);
  if (wantDeadline && targetDeadline > budget.deadlineAt) { budget.deadlineAt = targetDeadline; result.deadline = true; }
  const wantTokens = positiveInt(maxInputTokens);
  if (wantTokens && budget.used.inputTokens + wantTokens > budget.maxInputTokens) { budget.maxInputTokens = budget.used.inputTokens + wantTokens; result.inputTokens = true; }
  const wantCalls = positiveInt(maxToolCalls);
  if (wantCalls && budget.used.toolCalls + wantCalls > budget.maxToolCalls) { budget.maxToolCalls = budget.used.toolCalls + wantCalls; result.toolCalls = true; }
  result.extended = result.deadline || result.inputTokens || result.toolCalls;
  return result;
}

/** Human-readable reason, e.g. "运行时间 20 分钟" / "输入 token 400000" / "工具调用次数 120 次". */
export function describeBudgetReason(exhausted, locale = 'zh') {
  if (!exhausted) return '';
  const formats = BUDGET.reasonFormat[normalizeLocale(locale)] || BUDGET.reasonFormat.en;
  if (exhausted.reason === 'deadline') {
    const minutes = Math.round(exhausted.limit / 60_000);
    return minutes >= 1
      ? fillTemplate(formats.deadlineMinutes, { text: exhausted.reasonText, minutes })
      : fillTemplate(formats.deadlineSeconds, { text: exhausted.reasonText, seconds: Math.round(exhausted.limit / 1000) });
  }
  if (exhausted.reason === 'total-tokens') return fillTemplate(formats['total-tokens'], { limit: exhausted.limit });
  if (exhausted.reason === 'tool-calls') return fillTemplate(formats['tool-calls'], { text: exhausted.reasonText, limit: exhausted.limit });
  return fillTemplate(formats['input-tokens'], { text: exhausted.reasonText, limit: exhausted.limit });
}

/** The explicit assistant reply the chat loop publishes when the budget is gone. */
export function budgetExhaustedReply(exhausted, locale = 'en') {
  if (exhausted?.reason === 'policy-unavailable') return BUDGET.unavailableReply[normalizeLocale(locale)] || BUDGET.unavailableReply.en;
  const template = BUDGET.replyTemplate[normalizeLocale(locale)] || BUDGET.replyTemplate.en;
  return fillTemplate(template, { reason: describeBudgetReason(exhausted, locale) });
}

/** Input tokens of one provider receipt; raw or normalized usage shapes. */
export function receiptInputTokens(receipt) {
  const usage = receipt?.usage;
  if (!usage || typeof usage !== 'object') return null;
  const value = usage.input ?? usage.input_tokens ?? usage.prompt_tokens;
  return Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;
}

// Activated at run entry, before context preparation or any model/tool work.
// Child reservations cannot spend the parent's delivery allowance.
export function reserveDelivery(budget) {
  if (!budget || budget.delivery) return budget;
  // A child can inherit less than a configured member minimum (e.g. a
  // one-minute team plan). Keep at most half that time and half the token
  // pool for the draft, with the check scaled in the same proportion.
  const halfTime = budget.parent ? Math.max(0, Math.floor((budget.deadlineAt - budget.startedAt) / 2)) : Infinity;
  const total = budget.maxTotalTokens ?? Infinity;
  budget.delivery = {
    deadlineMs: Math.min(DELIVERY.deadlineMs, halfTime),
    inputTokens: Math.min(DELIVERY.inputTokens, Math.floor(budget.maxInputTokens / 4), Math.floor(total / 16)),
    outputTokens: budget.parent ? Math.min(DELIVERY.outputTokens, Math.floor(total / 2)) : DELIVERY.outputTokens,
    issued: false, checked: false,
  };
  return budget;
}
export function workRemainingMs(budget, now) {
  if (!budget) return Infinity;
  const own = Math.max(0, remainingMs(budget, now) - (budget.delivery?.deadlineMs || 0));
  return Math.min(own, budget.parent ? workRemainingMs(budget.parent, now) : Infinity);
}
// The hosts supply an opaque ID per transport attempt. Portable callers that
// do not have an ID source use the next free slot in this root's own ledger.
// A claim belongs to the admitting pool. Ancestors only mirror its charge.
const validClaimId = id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id);
const tokenCount = n => Number.isSafeInteger(n) && n >= 0;
const phases = ['work', 'delivery', 'delivery-check'];

// A damaged aggregate may still cover this one claim while omitting a live
// sibling. Reconcile against all open reservations before spending or releasing.
function holdsMatch({ modelClaims = {}, pendingInput = 0, pendingOutput = 0, maxTotalTokens }) {
  if (!modelClaims || typeof modelClaims !== 'object' || Array.isArray(modelClaims)) return false;
  let input = 0, output = 0;
  for (const [id, row] of Object.entries(modelClaims)) {
    if (!validClaimId(id) || !row || !tokenCount(row.inputTokens) || !tokenCount(row.outputTokens)
        || !phases.includes(row.phase) || typeof row.owner !== 'boolean') return false;
    if (row.receipt !== undefined) {
      if (typeof row.receipt !== 'string' || !/^(recovered|released|[0-9]+:[0-9]+:[0-9]+)$/.test(row.receipt)) return false;
      continue;
    }
    input += row.inputTokens;
    if (maxTotalTokens != null) output += row.outputTokens;
  }
  return tokenCount(input) && input === pendingInput && tokenCount(output) && output === pendingOutput;
}

function localClaimId(budget) {
  let root = budget;
  while (root?.parent) root = root.parent;
  const history = root?.modelClaims || {};
  let next = Object.keys(history).length + 1;
  while (Object.hasOwn(history, 'model:' + next)) next++;
  return 'model:' + next;
}

export function admitModel(budget, { phase = 'work', inputTokens = 0, outputTokens = 0, claimId = localClaimId(budget) } = {}) {
  if (!phases.includes(phase)) throw new Error('Unknown model budget phase');
  const refuse = reason => ({ allowed: false, exhausted: { code: BUDGET_EXHAUSTED, reason }, budget });
  if (!validClaimId(claimId) || !tokenCount(inputTokens) || !tokenCount(outputTokens)) return refuse('invalid-reservation');
  const exhausted = budgetExhausted(budget, undefined, { phase, inputTokens, outputTokens });
  if (exhausted) return { allowed: false, exhausted, budget };
  if (phase !== 'work' && (!budget?.delivery || budget.delivery[phase === 'delivery' ? 'issued' : 'checked'])) {
    return refuse('delivery-unavailable');
  }
  for (let node = budget; node; node = node.parent) {
    if (!holdsMatch(node)) return refuse('invalid-reservation');
    if (Object.hasOwn(node.modelClaims || {}, claimId)) return refuse('duplicate-reservation');
  }
  if (phase !== 'work') budget.delivery[phase === 'delivery' ? 'issued' : 'checked'] = true;
  for (let node = budget; node; node = node.parent) {
    node.modelClaims ??= {};
    node.modelClaims[claimId] = { inputTokens, outputTokens, phase, owner: node === budget };
    node.pendingInput = (node.pendingInput || 0) + inputTokens;
    if (node.maxTotalTokens != null) node.pendingOutput = (node.pendingOutput || 0) + outputTokens;
  }
  return { allowed: true, budget, claim: { claimId, inputTokens, outputTokens, phase } };
}

/** What an attempt cost that ended in a failure of the service. The host adds only the usage the service reported. */
function failureUsage(claim, { failure, inputTokens, rawInputTokens, outputTokens }) {
  const received = Math.max(0, Number(failure.receivedTokens) || 0);
  // A completed reply without content, or the beginning of one: the service did read the request.
  const read = received > 0 || failure.kind === 'empty';
  const input = inputTokens ?? (read ? claim?.inputTokens || 0 : 0);
  return { inputTokens: input, rawInputTokens: rawInputTokens ?? input, outputTokens: Math.max(outputTokens ?? 0, received) };
}
// Validate the entire chain before modifying any pool. Retain settled identities
// for the lifetime of the run so a late callback cannot release a sibling's hold.
export function settleModel(budget, claim, usage = {}) {
  if (!budget) return budget;
  const issue = code => { budget.claimIssue = code; return budget; };
  const id = claim?.claimId;
  if (!validClaimId(id)) return issue('BUDGET_CLAIM_UNKNOWN');
  const failure = usage?.failure;
  const cost = failure ? failureUsage(claim, usage) : usage;
  const { inputTokens = 0, rawInputTokens = inputTokens, outputTokens = 0 } = cost || {};
  if (!usage || ![inputTokens, rawInputTokens, outputTokens].every(tokenCount)) return issue('BUDGET_CLAIM_INVALID');
  const release = !!failure && !inputTokens && !rawInputTokens && !outputTokens;
  const receipt = release ? 'released' : [inputTokens, rawInputTokens, outputTokens].join(':');
  for (let node = budget; node; node = node.parent) {
    if (!Object.hasOwn(node.modelClaims || {}, id)) return issue('BUDGET_CLAIM_UNKNOWN');
    if (!holdsMatch(node)) return issue('BUDGET_CLAIM_INVALID');
    const row = node.modelClaims[id];
    if (row.owner !== (node === budget) || row.phase !== claim.phase ||
        row.inputTokens !== claim.inputTokens || row.outputTokens !== claim.outputTokens) return issue('BUDGET_CLAIM_INVALID');
    if (row.receipt !== undefined) {
      return node === budget && row.receipt === receipt ? budget : issue('BUDGET_CLAIM_CONFLICT');
    }
  }
  for (let node = budget; node; node = node.parent) {
    const row = node.modelClaims[id];
    node.modelClaims[id] = { ...row, receipt };
    node.pendingInput -= row.inputTokens;
    if (node.maxTotalTokens != null) node.pendingOutput -= row.outputTokens;
  }
  // A late refusal may release only its own delivery slot. Replay checks
  // above must finish before the flags shared with the next attempt change.
  if (release && budget.delivery) {
    if (claim.phase === 'delivery') budget.delivery.issued = false;
    if (claim.phase === 'delivery-check') budget.delivery.checked = false;
  }
  return recordUsage(budget, { providerCalls: 1, inputTokens, rawInputTokens, outputTokens });
}

// On resume each pool absorbs its own saved totals. Its ancestors have their
// own checkpoints and must not be charged again when a member is restored.
export function recoverModels(budget) {
  const invalid = () => { throw Object.assign(new Error('Invalid model reservation snapshot.'), { code: 'BUDGET_CLAIM_INVALID' }); };
  const { modelClaims, pendingInput = 0, pendingOutput = 0 } = budget;
  if (!tokenCount(pendingInput) || !tokenCount(pendingOutput)) invalid();
  let calls = 0;
  if (modelClaims === undefined) {
    // Older phone snapshots only stored an aggregate in-flight allowance.
    if (pendingInput || pendingOutput) calls = 1;
  } else {
    if (!holdsMatch(budget)) invalid();
    for (const [id, row] of Object.entries(modelClaims)) {
      if (row.receipt !== undefined) continue;
      calls++;
      modelClaims[id] = { ...row, receipt: 'recovered' };
    }
  }
  if (calls) {
    recordUsage({ ...budget, parent: null }, { inputTokens: pendingInput, outputTokens: pendingOutput, providerCalls: calls });
    budget.pendingInput = 0;
    budget.pendingOutput = 0;
  }
  return budget;
}

// The output allowance is shared by API/native/member Hosts. It includes
// in-flight sibling claims and preserves every ancestor's delivery reserve.
export function modelOutputLimit(budget, { phase = 'work', inputTokens = 0, cap = Infinity } = {}) {
  let left = Infinity;
  for (let node = budget; node; node = node.parent) {
    if (node.maxTotalTokens == null) continue;
    const reserve = node === budget && phase !== 'work' ? null : node.delivery;
    const held = heldTokens(reserve);
    left = Math.min(left, node.maxTotalTokens - held - totalCommitted(node) - inputTokens - 1);
  }
  if (budget?.delivery && phase === 'delivery' && !budget.delivery.checked) {
    // A large delivery prompt or a sibling may have used some headroom.
    // A shorter draft can still fit alongside the check's share of output.
    const draft = budget.delivery.outputTokens;
    const check = checkTokens(draft);
    left = check ? Math.min(draft, left * draft / (draft + check)) : Math.min(draft, left);
  } else if (budget?.delivery && phase === 'delivery-check') {
    left = Math.min(left, checkTokens(budget.delivery.outputTokens));
  }
  if (Number.isFinite(cap)) left = Math.min(left, cap);
  return Number.isFinite(left) ? Math.max(0, Math.floor(left)) : null;
}

export function memberTokenLimit(budget, maxTokens) {
  if (!budget || !positiveInt(maxTokens)) return budget;
  budget.maxInputTokens = Math.min(budget.maxInputTokens, positiveInt(maxTokens));
  budget.maxTotalTokens = Math.min(budget.maxTotalTokens ?? Infinity, positiveInt(maxTokens));
  return budget;
}
