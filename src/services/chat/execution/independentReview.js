// The independent review of a high-risk answer as a sub-agent of its own (shared/agent/independentReview.js
// has the rules). It runs like an internal member: its own context, its own share of the turn's budget and
// its own row in the task space. It gets the goal, the conversation, the evidence and the answer, never the
// lead's reasoning or tool chain, and it is offered no tool. One request, never repeated.
import { createOpenAICompatibleReply } from '../../../openai.js';
import { currentRequestContext } from '../../../runtime/requestScope.js';
import { runtimeMessage } from '../../../../shared/agent/runtimeMessages.js';
import { REVIEW_ROLE, REVIEW_LABEL } from '../../../../shared/agent/independentReview.js';
import { runInternalMembers } from './internalMembers.js';

// Reviews are numbered apart from the lead's assignments, whose numbers go on after a correction.
const REVIEW_INDEX = 900;
const REVIEW_TOKENS = 4096;

/**
 * Resolves to the reviewer's verdict text, or null when it could not give one: no budget share left, a
 * failed or cut-off request, or a reply that is no verdict. `judge(text)` applies the verdict without
 * keeping it and returns null when there is none.
 */
export async function runIndependentReview({ request, judge, round, config, replyFn, signal, sseEmitter, chatId, onProviderResponse, run }) {
  const index = REVIEW_INDEX + round, stageId = `internal:${index}`, say = id => runtimeMessage(id, config?.replyLanguage);
  let requests = 0, ended = {};
  const reviewer = replyFn || createOpenAICompatibleReply;
  const once = options => {
    if (requests++) throw new Error('A review is one request.');
    return reviewer({ ...options, purpose: 'independent-review', maxTokens: Math.min(options.maxTokens || REVIEW_TOKENS, REVIEW_TOKENS) });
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
    [outcome] = await runInternalMembers({ config, signal, sseEmitter: emit, chatId, onProviderResponse, replyFn: once, ...(run ? { run } : {}),
      jobs: [{ role: REVIEW_ROLE, label: REVIEW_LABEL, index, id: `review-${round}`, callId: `review-${round}`, roundLimit: 1, tools: [],
        system: request.systemPrompt, task: request.messages[0].content }] });
  } finally {
    // A reader changes nothing, so the rules for repeating the lead's own operations stay as they were.
    if (effects) effects.active = active;
  }
  const text = outcome?.started && !signal?.aborted ? String(outcome.result?.output || '') : '';
  const verdict = text ? judge(text) : null;
  const passed = ['complete', 'deliver'].includes(verdict?.decision);
  sseEmitter?.('execution_event', { ...ended, kind: 'pipeline', id: stageId, module: 'compute', name: REVIEW_LABEL, role: REVIEW_ROLE, handoffStatus: undefined,
    status: verdict ? 'completed' : signal?.aborted ? 'cancelled' : 'failed',
    output: [say(verdict ? passed ? 'output.reviewPassed' : 'output.reviewReturned' : 'output.reviewUnavailable'), verdict?.explanation].filter(Boolean).join(' · ') });
  return verdict ? text : null;
}
