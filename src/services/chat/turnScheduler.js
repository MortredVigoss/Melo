// A turn owns its chat until execution and persistence settle. Other chats
// have independent lanes; cancellation never releases an executing lane early.
import { startStage } from '../../runtime/performanceTrace.js';
import { resolve } from 'node:path';
import { realpathSync } from 'node:fs';

const lanes = new Map();

function canonicalHome(home) {
  try { return realpathSync(home); } catch { return resolve(home); }
}

const laneKey = ({ home, chatId }) => JSON.stringify([canonicalHome(home), chatId]);

function occupy(key, work) {
  lanes.set(key, work);
  const cleanup = () => { if (lanes.get(key) === work) lanes.delete(key); };
  work.then(cleanup, cleanup);
}

/** null when no turn has the chat. Otherwise resolves when the last one that is known now has ended. */
export const chatBusy = chat => lanes.get(laneKey(chat))?.then(() => {}, () => {}) || null;

/**
 * Takes a free chat for a turn that needs some preparation first, or returns null
 * when the chat is busy. The turn is scheduled with the hold as `hold` and does not
 * wait; turns of the user that come meanwhile wait for it. `release` ends a hold
 * that no turn used, and does nothing while a turn uses it.
 */
export function holdChat(chat) {
  const key = laneKey(chat);
  if (lanes.has(key)) return null;
  let end, taken = false;
  occupy(key, new Promise(done => { end = done; }));
  return Object.freeze({
    release() { if (!taken) end(); },
    /** For scheduleChatTurn: the function that gives the chat back, once and only for this chat. */
    take(wanted) { if (taken || wanted !== key) return null; taken = true; return end; },
  });
}

// `onWork` receives the turn itself once it starts: a stopped turn answers its
// caller at once, while it still ends the step in hand and saves how it ended.
export function scheduleChatTurn({ home, chatId, signal, onWork, hold = null }, execute) {
  const doneWaiting=startStage('turn.queue.wait');
  const key = laneKey({ home, chatId });
  const giveBack = hold?.take(key);
  const prior = giveBack ? Promise.resolve() : lanes.get(key) || Promise.resolve();
  const work = prior.catch(() => {}).then(() => {
    doneWaiting();
    signal?.throwIfAborted();
    const turn = execute();
    onWork?.(turn);
    return turn;
  });
  if (giveBack) work.then(giveBack, giveBack); else occupy(key, work);
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason || new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
