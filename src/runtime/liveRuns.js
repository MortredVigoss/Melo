// The runs of this Melo home that are going on right now.
//
// The background service owns a run. A window only watches it: closing the
// window, or losing the connection, ends the watching and nothing else. A run
// ends when its work ends, when the user stops it, or when Melo quits.
//
// This registry is what every surface reads: the list of running tasks, the
// stop button, the notifications of the Mac app and a window that comes back.
// It also keeps what happened in a conversation until the user has looked there.
// It lives in memory. What a run did is saved by the work itself, and a run cut
// off by a quit or a crash is recorded as interrupted and never repeated.
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRunReplay } from './runReplay.js';
import { currentRequestContext } from './requestScope.js';

/** How many runs may go on at once. A further message of the user is refused until one has ended. */
export const LIVE_RUN_LIMIT = 5;
export const MELO_CLOSING = 'MELO_CLOSING';

// A finished run stays readable for a window that reconnects just after its end.
const KEEP_MS = 10 * 60_000, KEEP_RUNS = 20, KEEP_NOTICES = 50, KEEP_UNREAD = 50;
// A stop can overtake the message it is meant for; the message is then refused on arrival.
const EARLY_STOP_MS = 60_000;
const TITLE_CHARS = 80;

const abortError = (message, code) => Object.assign(new Error(message), { name: 'AbortError', code });
/** Why a run ends when Melo quits: nobody stopped it, so it is recorded as interrupted (turnLedger.js). */
export const closingError = () => abortError('Melo is closing.', MELO_CLOSING);
const runError = (code, message, statusCode) => Object.assign(new Error(message), { code, statusCode });
const oneLine = text => String(text || '').replace(/\s+/g, ' ').trim();

export function createLiveRuns({ limit = LIVE_RUN_LIMIT, now = Date.now } = {}) {
  const runs = new Map(), earlyStops = new Map(), sleepers = new Set(), unread = new Map();
  let notices = [];
  // Numbers a reader compares with the last one it saw. They start at the time, so that they also grow across restarts.
  let revision = now(), noticeId = now();
  let closing = false;

  const keyOf = (chatId, requestId) => JSON.stringify([chatId ?? null, requestId ?? null]);
  const active = () => [...runs.values()].filter(run => !run.outcome);
  const present = run => ({
    runId: run.runId, requestId: run.requestId, chatId: run.chatId, kind: run.kind, title: run.title,
    status: run.stopping ? 'stopping' : run.questions.size ? 'waiting' : 'running', startedAt: run.startedAt,
  });
  function changed() {
    revision = Math.max(revision + 1, now());
    for (const wake of [...sleepers]) wake();
  }
  // `requestId`: the message that started the run. A window knows by it a reply it has shown itself.
  function tell(kind, { runId, requestId, chatId, title, language }) {
    noticeId = Math.max(noticeId + 1, now());
    notices = [...notices, { id: noticeId, kind, runId, requestId, chatId, title, language }].slice(-KEEP_NOTICES);
    if (!chatId) return;
    unread.delete(chatId);
    unread.set(chatId, { chatId, notice: noticeId, kind, runId, requestId, title, language });
    if (unread.size > KEEP_UNREAD) unread.delete(unread.keys().next().value);
  }
  const notice = (run, kind) => { if (run.notify) tell(kind, run); };
  // The question of a run needs nobody any more.
  function settleQuestion(run) {
    const entry = unread.get(run.chatId);
    if (entry?.kind === 'needs_you' && entry.runId === run.runId) unread.delete(run.chatId);
  }
  function forget() {
    const ended = [...runs.values()].filter(run => run.outcome);
    ended.forEach((run, index) => { if (index < ended.length - KEEP_RUNS || now() - run.endedAt > KEEP_MS) runs.delete(run.runId); });
    for (const [key, at] of earlyStops) if (now() - at > EARLY_STOP_MS) earlyStops.delete(key);
  }
  function abort(run, reason) {
    if (run.outcome || run.stopping) return;
    run.stopping = true;
    changed();
    run.stop(reason);
  }

  /**
   * Registers a run whose work the caller does. `stop(reason)` must end that work;
   * the caller reports the end with `finish`. `limited` is for work the user starts by hand.
   */
  function open({ kind = 'chat', runId = randomUUID(), requestId = null, chatId = null, title = '', fingerprint = null, language = '', notify = true, limited = false, stop = () => {} }) {
    if (closing) throw runError(MELO_CLOSING, 'Melo is closing.', 503);
    if (limited && active().length >= limit) throw runError('RUN_LIMIT', `${limit} tasks are already running. Wait for one to finish, or stop one.`, 429);
    forget();
    let settle;
    const run = {
      runId, requestId, chatId, kind, title: oneLine(title).slice(0, TITLE_CHARS), fingerprint, language, notify, stop,
      startedAt: now(), endedAt: null, stopping: false, outcome: null, questions: new Set(), watchers: new Set(), replay: createRunReplay(),
      done: new Promise(done => { settle = done; }),
    };
    runs.delete(runId);
    runs.set(runId, run);
    changed();
    const handle = {
      run,
      emit(event, payload) {
        if (run.outcome) return;
        run.replay.record(event, payload);
        for (const watcher of [...run.watchers]) watcher(event, payload);
      },
      /** The run asked the user something and does nothing until the answer. */
      waiting(questionId) {
        if (run.outcome) return;
        const first = run.questions.size === 0;
        run.questions.add(questionId);
        if (first && !run.stopping) notice(run, 'needs_you');
        changed();
      },
      answered(questionId) {
        run.replay.answered(questionId);
        if (!run.questions.delete(questionId)) return;
        if (!run.questions.size) settleQuestion(run);
        changed();
      },
      /** `outcome`: { result } | { error }. `failed`: a result that did not deliver. `needsUser`: something was left for the user. `stopped`: the user ended it elsewhere. */
      finish(outcome = {}) {
        if (run.outcome) return;
        run.outcome = { ...outcome, stopped: run.stopping || outcome.stopped === true };
        run.endedAt = now();
        run.questions.clear();
        settleQuestion(run);
        if (!run.outcome.stopped) notice(run, outcome.error || outcome.failed ? 'problem' : outcome.needsUser ? 'needs_you' : outcome.partial ? 'partial' : 'done');
        run.watchers.clear();
        // What it did is saved; a window that comes now gets the result.
        run.replay.clear();
        changed();
        settle(run.outcome);
      },
    };
    if (earlyStops.delete(keyOf(chatId, requestId))) abort(run, abortError('Stopped by the user.', 'ABORTED'));
    return handle;
  }

  function find({ runId, chatId, requestId } = {}) {
    if (runId) return runs.get(runId) || null;
    if (!requestId) return null;
    return [...runs.values()].findLast(run => run.requestId === requestId && (chatId == null || run.chatId === chatId)) || null;
  }

  /** Shows `onEvent(event, payload)` the run so far, then everything new. Returns the function that stops watching. */
  function watch(run, onEvent) {
    for (const { event, payload } of run.replay.events()) onEvent(event, payload);
    if (run.outcome) return () => {};
    run.watchers.add(onEvent);
    return () => run.watchers.delete(onEvent);
  }

  /** The user stops a run. False when nothing with this identity is running (yet). */
  function stop({ runId, chatId, requestId } = {}) {
    const run = find({ runId, chatId, requestId });
    if (run && !run.outcome) { abort(run, abortError('Stopped by the user.', 'ABORTED')); return true; }
    if (!run && requestId) { forget(); earlyStops.set(keyOf(chatId, requestId), now()); }
    return false;
  }

  /** Something that came due outside a run, such as a reminder. `id` names it in place of a run. */
  function announce({ kind, id, chatId, title = '', language = '' }) {
    tell(kind, { runId: `${kind}_${id}`, chatId, title: oneLine(title).slice(0, TITLE_CHARS), language });
    changed();
  }

  /** The user has looked at a conversation, up to this notice. What came after it stays unread. */
  function seen({ chatId, notice: upTo = Infinity } = {}) {
    if (!(unread.get(chatId)?.notice <= upTo)) return false;
    unread.delete(chatId);
    changed();
    return true;
  }

  /** Melo quits: no new run, every run is told to end, and the promise resolves when all of them have saved their end. */
  function close() {
    closing = true;
    const open = active();
    for (const run of open) abort(run, closingError());
    changed();
    return Promise.all(open.map(run => run.done)).then(() => {});
  }

  const snapshot = ({ notice: last } = {}) => ({
    revision, limit, runs: active().map(present), notice: noticeId,
    // A reader without a number starts here and is not told about the past, except for what came due
    // before anybody could ask: a reminder that was missed while Melo was closed.
    notices: notices.filter(row => Number.isFinite(last) ? row.id > last : row.kind === 'reminder' && unread.get(row.chatId)?.notice >= row.id),
    unread: [...unread.values()],
  });

  /** The state as soon as it differs from revision `after`, or as it is after `waitMs`. */
  async function changes({ after, notice: last, waitMs = 0, signal } = {}) {
    if (waitMs > 0 && after === revision && !closing && !signal?.aborted) await new Promise(done => {
      const wake = () => { clearTimeout(timer); sleepers.delete(wake); signal?.removeEventListener('abort', wake); done(); };
      const timer = setTimeout(wake, waitMs);
      sleepers.add(wake);
      signal?.addEventListener('abort', wake, { once: true });
    });
    return snapshot({ notice: last });
  }

  return { open, find, watch, stop, announce, seen, close, changes, snapshot };
}

const homes = new Map();
/** The registry of a Melo home. Two parts of the service that name the same home share it. */
export function liveRunsFor(home = currentRequestContext()?.home) {
  const key = resolve(home);
  if (!homes.has(key)) homes.set(key, createLiveRuns());
  return homes.get(key);
}
