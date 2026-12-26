// What the transport knows about a failed model request, kept on the error as `failure`. Whether the request is
// sent again (shared/agent/modelRetry.js) is decided from these facts; the message is only for people to read.

const named = values => [...new Set(values.filter(value => typeof value === 'string' && value))];

// `Retry-After` is a number of seconds or a date; OpenAI-compatible services also send milliseconds.
function retryAfter(headers, now = Date.now()) {
  const exact = Number.parseFloat(headers?.get?.('retry-after-ms') || '');
  if (Number.isFinite(exact)) return Math.max(0, exact);
  const value = headers?.get?.('retry-after');
  if (!value) return null;
  const waitMs = /^\s*\d+(\.\d+)?\s*$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(waitMs) ? Math.max(0, waitMs) : null;
}

const errorCodes = body => named([body?.error?.code, body?.error?.type, body?.code, body?.detail?.code, body?.response?.error?.code, body?.response?.error?.type]);

/** The service answered with an error status; `body` is its parsed answer, when it could be read. */
export function httpFailure(message, response, body = null) {
  return Object.assign(new Error(message), { failure: { kind: 'http', status: response.status, codes: errorCodes(body), retryAfterMs: retryAfter(response.headers) } });
}

/** The stream reported an error, or ended before the reply was complete. */
export function streamFailure(message, event = null) {
  // Gateways report the status of the service behind them as a number inside the stream.
  const status = Number(event?.error?.code ?? event?.code);
  return Object.assign(new Error(message), { failure: { kind: 'stream', ...(status >= 400 && status < 600 ? { status } : {}), codes: errorCodes(event) } });
}
export const stalledFailure = message => Object.assign(new Error(message), { failure: { kind: 'stalled', codes: [] } });
export const emptyFailure = message => Object.assign(new Error(message), { failure: { kind: 'empty', codes: [] } });

// Undici gives up on a silent connection by itself after a while. That is a stalled service, not a broken line.
const SILENCE = ['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'];

/** The facts of any error a request ended with. Null: not a failure of the service, such as a stop or our own time limit. */
export function requestFailure(error) {
  if (!error || ['AbortError', 'TimeoutError'].includes(error.name)) return null;
  if (error.failure) return error.failure;
  // fetch reports a broken connection as "fetch failed" or "terminated", with the system code further down.
  const codes = [];
  for (let at = error, depth = 0; at && depth < 5; at = at.cause, depth++) codes.push(at.code);
  const found = named(codes);
  if (!found.length) return null;
  return { kind: found.some(code => SILENCE.includes(code)) ? 'stalled' : 'network', codes: found };
}
