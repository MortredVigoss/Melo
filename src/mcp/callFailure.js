import { ProtocolError, SdkErrorCode, SdkHttpError } from '@modelcontextprotocol/client';

const NEVER_SENT = new Set([SdkErrorCode.NotConnected, SdkErrorCode.NotInitialized, SdkErrorCode.CapabilityNotSupported,
  SdkErrorCode.MethodNotSupportedByProtocolVersion, 'UND_ERR_CONNECT_TIMEOUT']);
const NEVER_CONNECTED = new Set(['connect', 'getaddrinfo']);

/** The reasons an error carries: itself, its causes, and every address that was tried. */
function* reasons(error, depth = 0) {
  if (!error || depth > 6) return;
  yield error;
  yield* reasons(error.cause, depth + 1);
}
function neverSent(error) {
  for (const reason of reasons(error)) {
    if (NEVER_SENT.has(reason.code) || NEVER_CONNECTED.has(reason.syscall)) return true;
    if (Array.isArray(reason.errors) && reason.errors.length) return reason.errors.every(neverSent);
  }
  return false;
}

/**
 * What is known about a call that returned no result.
 *
 * `answered`  the server replied to it, with an error of its own
 * `started`   the tool may have run: false only when the request cannot have reached it
 * `lost`      the connection has to be opened again before the next call
 */
export function callFailure(error, { sessionId } = {}) {
  if (error?.executionStarted === false) return { answered: false, started: false, lost: false }; // refused before it was sent on
  if (error instanceof ProtocolError) return { answered: true, started: true, lost: false };
  const status = error instanceof SdkHttpError ? error.status : undefined;
  // Bare 400/404 responses can be business errors after an effect. The
  // SDK's rejected session has no request id and precedes dispatch.
  if (status === 404 && sessionId) {
    let body;
    try { body = JSON.parse(error.data.text); } catch { /* ordinary HTTP response */ }
    if (body?.jsonrpc === '2.0' && body.id === null && body.error?.code === -32001 && !('result' in body)) {
      return { answered: false, started: false, lost: true };
    }
  }
  if (status === 401 || status === 403) return { answered: false, started: false, lost: false };
  if (status >= 400 && status < 500) return { answered: false, started: true, lost: status === 404 || status === 400 };
  if (neverSent(error)) return { answered: false, started: false, lost: true };
  // The limit on one call says nothing about the connection, and an unreadable answer is still an answer to it.
  return { answered: false, started: true, lost: ![SdkErrorCode.RequestTimeout, SdkErrorCode.InvalidResult].includes(error?.code) };
}
