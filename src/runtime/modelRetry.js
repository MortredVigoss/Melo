import { setTimeout as delay } from 'node:timers/promises';
import { modelRetry } from '../../shared/agent/modelRetry.js';
import { requestFailure } from '../providers/requestFailure.js';
import { traceEvent } from './loopTrace.js';

// The user's own usage limits (shared/agent/usageBudget.js) stop a request before it is sent.
const REFUSED_BY_LIMIT = ['BUDGET_EXCEEDED', 'BUDGET_UNKNOWN'];

/**
 * Sends a model request again when the service failed for the moment. `send` is one whole attempt, with whatever
 * is reserved and settled for it, so that every attempt is paid for by itself. Only the outermost layer repeats:
 * it hands `retryFailed: false` on, and a caller that must not wait passes the same.
 *
 * Everything a broken attempt had shown is taken back: the text starts again from nothing, and a search of the
 * provider that was still running is closed. When the user's usage limits do not allow another attempt, the caller
 * hears of the failure of the service, as without a retry.
 *
 * @param {(options: object) => Promise<any>} send
 * @param {{remainingMs?: () => number, applies?: (options: object) => boolean, pause?: Function}} [host]
 *   `remainingMs`: the time the run has left. `applies`: false leaves the request to the layer below.
 */
export function withModelRetry(send, { remainingMs = () => Infinity, applies = () => true, pause = delay } = {}) {
  return async function sendUntilAnswered(options) {
    if (options.retryFailed === false || !applies(options)) return send(options);
    const { signal, onDelta, onExecutionEvent } = options, limit = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : Infinity;
    const started = Date.now(), left = () => Math.min(limit - (Date.now() - started), remainingMs());
    let retries = 0, stalls = 0, broken = null;
    for (;;) {
      let shown = false, decided = null;
      const running = new Map();
      const decide = error => {
        if (decided?.error !== error) decided = { error, ...modelRetry({ failure: signal?.aborted ? null : requestFailure(error), retries, stalls, remainingMs: left() }) };
        return decided;
      };
      try {
        return await send({ ...options, retryFailed: false, retryAttempt: retries, willRetry: error => decide(error).retry,
          ...(limit < Infinity ? { timeoutMs: Math.max(1, left()) } : {}),
          ...(typeof onDelta === 'function' ? { onDelta: chunk => { shown ||= Boolean(chunk?.delta || chunk?.text); return onDelta(chunk); } } : {}),
          ...(typeof onExecutionEvent === 'function' ? { onExecutionEvent: event => {
            if (event?.id) { if (event.status === 'running') running.set(event.id, event); else running.delete(event.id); }
            return onExecutionEvent(event);
          } } : {}),
        });
      } catch (error) {
        const next = decide(error);
        if (!next.retry) throw broken && REFUSED_BY_LIMIT.includes(error?.code) ? broken : error;
        broken = error;
        const { kind, status = null, codes = [] } = requestFailure(error);
        traceEvent('model.request.retry', { kind, status, code: codes[0] || null, retry: retries + 1, delayMs: next.delayMs });
        for (const event of running.values()) onExecutionEvent({ ...event, status: 'interrupted' });
        if (shown) await onDelta({ delta: '', text: '', restart: true });
        retries += 1; if (kind === 'stalled') stalls += 1;
        await pause(next.delayMs, undefined, { signal }).catch(() => {});
        signal?.throwIfAborted();
      }
    }
  };
}
