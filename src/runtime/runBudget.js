// Compatibility entry: the budget policy is shared with the native Host bridges.
export {
  memberTokenLimit, modelOutputLimit, reserveDelivery, workRemainingMs, settleModel,
  DEFAULT_RUN_DEADLINE_MS,
  DEFAULT_RUN_MAX_INPUT_TOKENS,
  DEFAULT_RUN_MAX_TOOL_CALLS,
  armBudget,
  remainingMs,
  requestTimeoutMs,
  recordUsage,
  budgetExhausted,
  narrowBudget,
  extendBudget,
  describeBudgetReason,
  budgetExhaustedReply,
  receiptInputTokens,
} from '../../shared/agent/runBudget.js';

import { randomUUID } from 'node:crypto';
import { admitModel as admit, createRunBudget as createSharedBudget, receiptInputTokens as providerInputTokens, recordUsage } from '../../shared/agent/runBudget.js';
import { runClock } from './userWait.js';

/** Every run on this Host is timed by one kind of clock (userWait.js), whoever creates its budget. */
export const createRunBudget = ({ now = runClock(), ...options } = {}) => createSharedBudget({ ...options, now });

export function admitModel(budget, options = {}) {
  return admit(budget, { ...options, claimId: options.claimId ?? randomUUID() });
}

// What one model request charges to the turn's input-token budget (coding plan 2026-11-28, P0-1).
// The budget took the provider's whole input count, cached tokens included, while a request whose
// prefix is cached costs about a tenth for those tokens. Every request of a turn re-sends the whole
// conversation and tool chain, so a coding turn reached 400,000 after ten or so requests although
// most of it had been read from the cache. Cached input now counts at a tenth; a receipt without a
// cache figure counts in full, as before. Only the normalized usage (`normalizeUsage`, whose `input`
// includes the cached tokens) carries `cached`.
export const CACHED_INPUT_WEIGHT = 0.1;
export function chargedInputTokens(receipt, weight = CACHED_INPUT_WEIGHT) {
  const total = providerInputTokens(receipt);
  if (total === null) return null;
  const cached = Number(receipt?.usage?.cached);
  if (!Number.isFinite(cached) || cached <= 0) return total;
  const reads = Math.min(cached, total);
  return Math.ceil(total - reads + reads * weight);
}

/** Charge a finished request that was made beside the turn's own calls. */
export const recordReceipt = (budget, receipt) => recordUsage(budget, { inputTokens: chargedInputTokens(receipt) ?? 0, rawInputTokens: providerInputTokens(receipt) ?? 0,
  outputTokens: receipt.usage?.output ?? receipt.usage?.output_tokens ?? receipt.usage?.completion_tokens ?? 0 });
