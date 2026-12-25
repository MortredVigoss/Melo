import { createFunctionCallingSession } from '../tools/functionCalling.js';
import { deliveryRequest, deliveryCandidate, hostEvidenceReply } from '../../shared/agent/limitDelivery.js';
import { requestTimeoutMs, budgetExhausted } from './runBudget.js';

/** Out of time: what is written or read is still handed over. Stopped by someone: nothing more is done. */
export const endedBy = signal => signal.reason?.name === 'TimeoutError' ? 'DEADLINE_EXCEEDED' : 'CANCELLED';

// The turn ran out of its allowance. `candidate` is the last answer the Agent wrote in it: that answer is
// delivered as written, without another request. Only when there is none is the model asked to write one,
// once and without tools. No tool registry enters this function. The caller passes the same metered provider
// used by its working loop; usage and cancellation remain Host-owned.
export async function runLimitDelivery({ task, observations, reason, fallback, candidate: pending = '', createReply, options, budget, signal, locale }) {
  const cancelled = () => signal?.aborted && endedBy(signal) === 'CANCELLED';
  const deliver = (text, written) => ({ reply: text, task: deliveryCandidate(task, text, reason, written, observations), terminalReason: 'LIMIT_DELIVERED' });
  const stopped = () => ({ reply: hostEvidenceReply(fallback, locale), task,
    terminalReason: signal?.aborted ? endedBy(signal) : reason });
  if (String(pending || '').trim() && !cancelled()) return deliver(String(pending), true);
  if (signal?.aborted || !budget?.delivery || budgetExhausted(budget, undefined, { phase: 'delivery' })) return stopped();
  const parser = createFunctionCallingSession(options || {}, []);
  // The request carries no tools, but it must still travel on the connection's
  // own protocol. An empty tool list without a protocol is read by the provider
  // dispatcher as the OpenAI Responses protocol, which every Anthropic and
  // chat-completions connection rejects (2026-11-10 latency audit L1).
  const transport = parser.native ? { functionTools: [], toolProtocol: parser.protocol } : { functionTools: undefined, toolProtocol: undefined };
  try {
    const parsed = parser.parse(await createReply({ ...options, ...deliveryRequest(task, observations, reason), signal,
      budgetPhase: 'delivery', purpose: 'limit-delivery', maxTokens: 8192, timeoutMs: requestTimeoutMs(budget, { phase: 'delivery' }), kind: 'delivery', workspacePath: null, toolChoice: 'none', tools: [], functions: [], ...transport,
      nativeWebSearchEnabled: false, nativeImageGenerationEnabled: false, onDelta: undefined, onReasoningDelta: undefined, onNativeToolEvent: undefined, onExecutionEvent: undefined }));
    return parsed.text.trim() && !parsed.toolCalls.length ? deliver(parsed.text, false) : stopped();
  } catch {
    return stopped();
  }
}
