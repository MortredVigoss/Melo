import { errorPayload } from '../services/chat/requestContract.js';
import { requestIdentity } from '../runtime/requestContext.js';
import { liveRunsFor } from '../runtime/liveRuns.js';
import { startSse, writeSseEvent } from './transport.js';

// Per subscriber. A reconnect starts with a complete snapshot. The shared
// replay buffer never depends on a particular reader's transport options.
export function createDraftEncoder(headers, voiceTurn = false) {
  const compact = !voiceTurn && headers?.['x-melo-text-stream'] === 'revisions-v1';
  let previous = '', version = 0;
  return chunk => {
    const { draftVersion, ...original } = chunk;
    if (!compact || !Number.isSafeInteger(draftVersion) || draftVersion <= 0) {
      version = 0;
      previous = '';
      return original;
    }
    const { text, delta } = chunk;
    const append = version === draftVersion && !chunk.restart && typeof text === 'string' &&
      typeof delta === 'string' && text.length === previous.length + delta.length &&
      text.endsWith(delta) && text.startsWith(previous);
    if (version !== draftVersion || chunk.restart) previous = '';
    version = draftVersion;
    previous = typeof text === 'string' ? text : previous + (delta || '');
    if (!append) return chunk;
    const {text: snapshot, ...piece} = chunk;
    return piece;
  };
}

// A quiet run (a long command, a question that waits for the user) sends nothing for a long time.
const HEARTBEAT_MS = 20_000;

/** Calls `left` once when the client goes away before the response has ended. Returns the function that stops listening. */
export function whenClientLeaves(request, response, left) {
  const closed = () => { off(); if (!response.writableFinished) left(); };
  const off = () => { request.off('aborted', closed); response.off('close', closed); };
  request.once('aborted', closed);
  response.once('close', closed);
  return off;
}

/**
 * Shows a run over SSE: what happened so far, then everything new, then exactly
 * one of `done`, `aborted` and `error`. A client that goes away stops watching;
 * the run goes on. `present(result)` completes the result for this client.
 */
export async function streamRun(run, { request, response, present }) {
  response.setHeader('x-request-id', run.requestId);
  response.setHeader('x-run-id', run.runId);
  startSse(response);
  const heartbeat = setInterval(() => { if (!response.writableEnded && !response.destroyed) response.write(':wait\n\n'); }, HEARTBEAT_MS);
  let unwatch = () => {}, off = () => {};
  const left = new Promise(resolve => { off = whenClientLeaves(request, response, () => resolve(null)); });
  try {
    const encode = createDraftEncoder(request.headers, run.voiceTurn);
    unwatch = liveRunsFor().watch(run, (event, payload) => writeSseEvent(response, event, event === 'delta' ? encode(payload) : payload));
    const outcome = await Promise.race([run.done, left]);
    if (!outcome) return;
    const identity = requestIdentity(run);
    // A stop that came after the reply was saved changes nothing: the reply is there.
    if (outcome.error && outcome.stopped) writeSseEvent(response, 'aborted', { ...identity, ok: true });
    else if (outcome.error) writeSseEvent(response, 'error', errorPayload(outcome.error, run));
    else writeSseEvent(response, 'done', { ...identity, ...await present(outcome.result) });
    response.end();
  } finally {
    clearInterval(heartbeat);
    unwatch();
    off();
  }
}
