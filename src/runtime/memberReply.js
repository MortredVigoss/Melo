import { estimateMessagesTokens, estimateTextTokens } from '../memory/tokenEstimate.js';
import { budgetedReply } from './budgetedReply.js';
import { admitModel, modelOutputLimit, requestTimeoutMs, workRemainingMs } from './runBudget.js';
import { withModelRetry } from './modelRetry.js';

// Same admission for work, delivery and its check. Pending input/output claims
// prevent sibling calls from consuming one another's or the parent's reserve.
export function budgetedMemberReply(reply, budget) {
  return withModelRetry(async options => {
    options.signal?.throwIfAborted();
    const phase = options.budgetPhase || 'work';
    const input = estimateMessagesTokens(options.messages || []) + Math.ceil(estimateTextTokens((options.systemPrompt || '') + JSON.stringify(options.tools?.length ? options.tools : options.functionTools || [])) * 4 / 3) + 32;
    const limit = modelOutputLimit(budget, { phase, inputTokens: input, cap: options.maxTokens });
    if (limit === 0) throw Object.assign(new Error('Member delivery allowance cannot be spent by another request.'), { code: 'BUDGET_EXHAUSTED' });
    const timeoutMs = requestTimeoutMs(budget, { phase, ...(options.timeoutMs ? { cap: options.timeoutMs } : {}) });
    const admission = admitModel(budget, { phase, inputTokens: input, outputTokens: limit || 0 });
    if (!admission.allowed) throw Object.assign(new Error('Member model request exceeds its remaining allowance.'), { code: 'BUDGET_EXHAUSTED', exhausted: admission.exhausted });
    const answer = await budgetedReply(budget, admission.claim, { estimate: input, outputLimit: limit || 0 },
      { ...options, ...(limit == null ? {} : { maxTokens: limit }), timeoutMs }, reply);
    options.signal?.throwIfAborted();
    return answer;
  }, { remainingMs: () => workRemainingMs(budget), applies: options => (options.budgetPhase || 'work') === 'work' });
}
