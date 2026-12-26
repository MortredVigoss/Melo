// The independent review of a high-risk answer as a sub-agent of its own (shared/agent/independentReview.js
// has the rules). It runs like an internal member: its own context, its own share of the turn's budget and
// its own row in the task space. It gets the goal, the conversation, the pages and the answer, never the
// lead's reasoning or tool chain. It may read the web itself, so that something it has not been shown is
// looked up and not reported as missing. It has no tool that changes anything.
import { createOpenAICompatibleReply } from '../../../openai.js';
import { currentRequestContext } from '../../../runtime/requestScope.js';
import { runtimeMessage } from '../../../../shared/agent/runtimeMessages.js';
import { REVIEW_ROLE, REVIEW_LABEL } from '../../../../shared/agent/independentReview.js';
import { runInternalMembers } from './internalMembers.js';

export const REVIEW_TOOLS = Object.freeze(['web_search', 'fetch_url']);
// Reviews are numbered apart from the lead's assignments, whose numbers go on after a correction.
const REVIEW_INDEX = 900;
const REVIEW_TOKENS = 4096;
// Two rounds of reading, then the verdict.
const REVIEW_ROUNDS = 3;
const VERDICT_NOW = 'No more tool calls. Reply with the verdict JSON now, from what you have read.';

/**
 * Resolves to the reviewer's verdict text, or null when it could not give one: no budget share left, a
 * failed or cut-off request, or a reply that is no verdict. `judge(text)` applies the verdict without
 * keeping it and returns null when there is none. `tools`: the REVIEW_TOOLS this turn may use.
 */
export async function runIndependentReview({ request, tools = [], judge, round, config, replyFn, signal, sseEmitter, chatId, onProviderResponse, run }) {
  const index = REVIEW_INDEX + round, stageId = `internal:${index}`, say = id => runtimeMessage(id, config?.replyLanguage);
  const rounds = tools.length ? REVIEW_ROUNDS : 1;
  let requests = 0, ended = {};
  const reviewer = replyFn || createOpenAICompatibleReply;
  const read = options => {
    // A member that runs out writes a summary of its work. That is no verdict, so it is not asked for.
    // Sending a request again after the service failed is not another request.
    if (!options.retryAttempt && ++requests > rounds) throw new Error('The review ended without a verdict.');
    const last = requests === rounds && tools.length > 0;
    return reviewer({ ...options, purpose: 'independent-review', maxTokens: Math.min(options.maxTokens || REVIEW_TOKENS, REVIEW_TOKENS),
      ...(last ? { messages: [...options.messages, { role: 'user', content: VERDICT_NOW }] } : {}) });
  };
  // The member's own closing row would show its raw verdict; the row is closed below with what it means.
  const emit = (type, event) => {
    if (event?.id !== stageId) return sseEmitter?.(type, event);
    if (event.status === 'running') return sseEmitter?.(type, { ...event, input: say('output.reviewAssigned') });
    ended = event;
  };
  const effects = currentRequestContext()?.turnEffects, active = effects?.active;
  let outcome;
  try {
    [outcome] = await runInternalMembers({ config, signal, sseEmitter: emit, chatId, onProviderResponse, replyFn: read, ...(run ? { run } : {}),
      jobs: [{ role: REVIEW_ROLE, label: REVIEW_LABEL, index, id: `review-${round}`, callId: `review-${round}`, roundLimit: rounds, tools,
        system: request.systemPrompt, task: request.messages[0].content }] });
  } finally {
    // A reader changes nothing, so the rules for repeating the lead's own operations stay as they were.
    if (effects) effects.active = active;
  }
  const text = outcome?.started && !signal?.aborted ? String(outcome.result?.output || '') : '';
  const verdict = text ? judge(text) : null;
  sseEmitter?.('execution_event', { ...ended, kind: 'pipeline', id: stageId, module: 'compute', name: REVIEW_LABEL, role: REVIEW_ROLE, handoffStatus: undefined,
    status: verdict ? 'completed' : signal?.aborted ? 'cancelled' : 'failed',
    output: [say(!verdict ? 'output.reviewUnavailable' : verdict.independentReview?.doubts?.length ? 'output.reviewReturned' : 'output.reviewPassed'), verdict?.explanation].filter(Boolean).join(' · ') });
  return verdict ? text : null;
}
