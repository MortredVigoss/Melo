import { LONGEST_CALL } from './callTime.js';

// The requests of an MCP connection. Node gives up on a connection that has been silent for 300 seconds, whatever
// time the user allowed for one call: a slow tool then failed with "fetch failed", and an answer on a stream that
// had been quiet for longer was lost. How long a call may take is decided in one place (callTime.js), so the network
// waits a little longer than the longest call that can be set. It does not wait for ever: a server that died without
// closing its connection must not hold it until Melo quits.
export const SILENCE_MS = (LONGEST_CALL + 60) * 1000;

let network;
/** `fetch` for the MCP transport. Its limit belongs to this connection pool only; model requests keep theirs. */
export async function serverFetch(url, init) {
  // fetch and Agent come from the same package: an Agent does not fit the fetch of every Node version.
  network ??= import('undici').then(({ Agent, fetch }) => ({ fetch, dispatcher: new Agent({ headersTimeout: SILENCE_MS, bodyTimeout: SILENCE_MS }) }));
  const { fetch, dispatcher } = await network;
  return fetch(url, { ...init, dispatcher });
}
