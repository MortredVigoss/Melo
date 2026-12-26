import { AGENT_LOOP_CONTRACT } from './loopContract.js';

// Whether a model request that failed is sent once more, and after how long. One rule for every host. It is
// given what the transport knows about the failure, never the wording of a message:
//   kind          'http' (the service answered with an error status), 'stream' (it reported an error inside the
//                 stream, or the stream ended before the reply was complete), 'stalled' (it went silent),
//                 'empty' (a completed reply without content), 'network' (the connection itself failed)
//   status        the HTTP status
//   codes         the error codes and types the service named, or the system code of a network failure
//   retryAfterMs  the wait the service asked for
// Repeating a request repeats no action. The calls of a reply run only after the whole reply has arrived, and
// the results of earlier rounds are part of the request that is sent again.
const RULE = AGENT_LOOP_CONTRACT.modelRetry;
const NO = reason => ({ retry: false, delayMs: 0, reason });

export function modelRetry({ failure, retries = 0, stalls = 0, remainingMs = null } = {}) {
  if (!failure || typeof failure !== 'object') return NO('NOT_A_SERVICE_FAILURE');
  const codes = (Array.isArray(failure.codes) ? failure.codes : []).map(code => String(code || '')).filter(Boolean);
  // A refusal that the same request would only meet again: no quota, a wrong key, a request that is too long.
  if (codes.some(code => RULE.finalCodes.includes(code.toLowerCase()))) return NO('FINAL_ANSWER');
  const passing = failure.kind === 'http' || failure.status ? RULE.retryStatuses.includes(failure.status)
    : failure.kind === 'network' ? codes.some(code => RULE.networkCodes.includes(code.toUpperCase()))
      : ['stream', 'stalled', 'empty'].includes(failure.kind);
  if (!passing) return NO('FINAL_ANSWER');
  if (retries >= RULE.delaysMs.length || (failure.kind === 'stalled' && stalls >= RULE.stalledRetries)) return NO('RETRIES_USED');
  const asked = Number.isFinite(failure.retryAfterMs) && failure.retryAfterMs > 0 ? failure.retryAfterMs : 0;
  if (asked > RULE.maxWaitMs) return NO('WAIT_TOO_LONG');
  const delayMs = asked || Math.max(RULE.delaysMs[retries], failure.status === 429 ? RULE.rateLimitDelayMs : 0);
  if (Number.isFinite(remainingMs) && remainingMs - delayMs < RULE.minRemainingMs) return NO('NO_TIME_LEFT');
  return { retry: true, delayMs, reason: 'PASSING_FAILURE' };
}
