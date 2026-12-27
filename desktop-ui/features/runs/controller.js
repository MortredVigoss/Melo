// The one place that shows everything Melo is running (docs/background-runs-20261225.md).
// The background service owns the runs. This feature reads the list, stops a run,
// hands the list to the chat feature, and tells what happened out of sight.
import { t } from '../../i18n.js';
import { runsState, resetRunsState } from './state.js';
import { bindRunsContext, runsApi, render, bgRender, notify, refreshBootstrap, chatInView, followRuns, settledHere, sendingHere, pageIdle, userHere, replyInView } from './context.js';

// The service answers as soon as something changes. These are only for one that does not wait, or does not answer.
const BUSY_MS = 3000, IDLE_MS = 15_000;

export function installRunsController(context) {
  bindRunsContext(context);
  resetRunsState();
}

function schedule(delay) {
  clearTimeout(runsState.timer);
  runsState.timer = null;
  if (pageIdle()) return;
  runsState.timer = setTimeout(() => read({ wait: !runsState.reloadRequired }), delay ?? (runsState.runs.length ? BUSY_MS : IDLE_MS));
  runsState.timer?.unref?.();
}

const signature = ({ runs, unread }) => JSON.stringify([runs.map(run => [run.runId, run.status]), unread.map(row => row.notice)]);

// The list can name a reply after the user has read it here and gone on to another chat.
const replyKey = (chatId, requestId) => JSON.stringify([chatId, requestId]);
const wasShown = row => row.requestId && runsState.shown.has(replyKey(row.chatId, row.requestId));

function rememberReply() {
  const requestId = userHere() && replyInView();
  if (requestId) runsState.shown.add(replyKey(chatInView(), requestId));
}

// A notification may predate the first workspace or name a conversation
// created in the background. Keep it through failed reads, never through
// an explicit newer selection. Opening a chat is a write, so serialize it.
export function createNotificationOpener({ ready, exists, refresh, open, missing }) {
  let target = null, working = false;
  async function flush() {
    if (working || !target || !ready()) return;
    working = true;
    try {
      while (target && ready()) {
        const item = target;
        if (!exists(item.chatId)) {
          const ok = await refresh();
          if (item !== target) continue;
          if (!ok || !ready()) return;
          if (!exists(item.chatId)) { target = null; missing(item.chatId); return; }
        }
        await open(item.chatId);
        if (item === target) target = null;
      }
    } finally { working = false; }
  }
  return { request(chatId) { target = { chatId }; return flush(); }, flush };
}

/** The chat on screen is seen while the user is at this window, and so is a reply that was on screen before. */
function markSeen() {
  rememberReply();
  const here = userHere() && chatInView();
  const seen = runsState.unread.filter(row => wasShown(row) ||
    (here && row.chatId === here && runsState.presented === row.notice));
  if (!seen.length) return false;
  runsState.unread = runsState.unread.filter(row => !seen.includes(row));
  for (const row of seen) runsApi.seen(row.chatId, row.notice).catch(() => { /* Still unread at the next read, which tries again. */ });
  return true;
}

/** Reads the list now. A failed read keeps the last list and is repeated later. */
export async function refreshRuns() {
  if (pageIdle()) return;
  if (markSeen()) bgRender();
  if (runsState.request && !runsState.request.waiting) return;
  runsState.request?.waiting.abort();
  await read();
}

/** `wait`: answered when something has changed since the last read. */
async function read({ wait = false } = {}) {
  const state = runsState;
  clearTimeout(state.timer);
  if (pageIdle()) return;
  const request = state.request = { waiting: wait && state.revision ? new AbortController() : null }, startedAt = Date.now();
  const listened = Boolean(request.waiting), current = () => state === runsState && state.request === request;
  let delay;
  try {
    const { runs = [], notice, notices = [], unread = [], revision = 0 } = await runsApi.list({
      notice: state.notice, ...(request.waiting ? { after: state.revision, signal: request.waiting.signal } : {}),
    });
    // What a hidden window did not show is told when it comes back.
    if (!current() || pageIdle()) return;
    request.waiting = null;
    // Only a service that answers a listener at once with nothing new has to be asked at intervals.
    if (revision && (!listened || revision !== state.revision || Date.now() - startedAt > 1000)) delay = 0;
    const before = { runs: state.runs, unread: state.unread }, live = new Set(runs.map(run => run.runId));
    Object.assign(state, { runs, unread, revision, notice: notice || state.notice });
    rememberReply();
    for (const id of [...state.stopping]) if (!live.has(id)) state.stopping.delete(id);
    const mine = runId => { const run = [...runs, ...before.runs].find(item => item.runId === runId); return Boolean(run && settledHere(run.requestId)); };
    // One line per task: its end takes the place of its question.
    const news = notices.filter((row, index) => !mine(row.runId) && !notices.slice(index + 1).some(later => later.runId === row.runId));
    const ended = before.runs.some(run => !live.has(run.runId) && !mine(run.runId));
    // Merely opening the chat does not mean its newest reply has loaded.
    // Also retry when the server has already consumed the notice cursor.
    const here = userHere() && chatInView();
    const pending = here && unread.find(row => row.chatId === here && !wasShown(row)
      && row.notice !== state.presented && !(row.kind === 'needs_you' && live.has(row.runId)));
    if (state.reloadRequired || ended || pending || news.some(row => !live.has(row.runId))) {
      state.reloadRequired = true;
      const applied = await refreshBootstrap().catch(() => false);
      if (!current()) return;
      state.reloadRequired = applied === false;
      if (state.reloadRequired) delay = BUSY_MS;
      else if (pending && chatInView() === here && !pageIdle()) state.presented = pending.notice;
    }
    if (!current()) return;
    // The refresh itself may have painted this notice. Redraw after an
    // acknowledgment even if both the old and final unread lists are empty.
    const acknowledged = !pageIdle() && markSeen();
    if (!runs.length && !state.unread.length) state.open = false;
    if (acknowledged || signature(before) !== signature(state)) bgRender();
    // A reminder is told in its own chat too: its line there can be out of sight.
    for (const row of news) if (row.kind === 'reminder' || row.chatId !== chatInView()) notify({ text: t('「{title}」{state}', { title: row.title, state: row.text }), keep: true });
    followRuns(runs);
  } catch { /* The service answers again, or the page's own requests say why not. */ }
  finally {
    if (current()) {
      state.request = null;
      schedule(delay);
    }
  }
}

/**
 * render() hook. A reply that starts or ends here changes the list, and another
 * chat that comes into view may have a run of its own to show, and is seen now.
 */
export function followAfterRender() {
  rememberReply();
  const sending = sendingHere();
  if (runsState.sending !== sending) {
    runsState.sending = sending;
    clearTimeout(runsState.timer);
    runsState.timer = setTimeout(refreshRuns, 300);
    runsState.timer?.unref?.();
  }
  const chat = chatInView();
  if (runsState.chat === chat) return;
  runsState.chat = chat;
  // A navigation render contains the selected chat. Do not let a failed
  // background refresh re-render an old page as proof of a new receipt.
  const displayed = runsState.unread.find(row => row.chatId === chat && row.kind !== 'needs_you');
  runsState.presented = !runsState.reloadRequired && displayed ? displayed.notice : null;
  if (runsState.runs.length) queueMicrotask(() => followRuns(runsState.runs));
  if (runsState.unread.some(row => row.chatId === chat)) queueMicrotask(() => { if (markSeen()) bgRender(); });
}

async function stopRun(runId) {
  if (!runId || runsState.stopping.has(runId)) return;
  runsState.stopping.add(runId);
  render();
  try {
    await runsApi.stop(runId);
  } catch (error) {
    runsState.stopping.delete(runId);
    notify({ level: 'error', text: t('没能停止任务：{reason}', { reason: error.message }) });
    render();
  }
  await refreshRuns();
}

export const runsActions = {
  'toggle-live-runs': () => { runsState.open = !runsState.open; render(); },
  'stop-live-run': ({ trigger }) => stopRun(trigger.dataset.runId),
};

/** The click listener: a click outside the open list closes it. */
export function closeRunsOnOutsideClick(event) {
  if (!runsState.open) return;
  // Opening a chat from the list paints the page anyway.
  if (event.target.closest('.live-run__open')) { runsState.open = false; return; }
  if (event.target.closest('.live-runs')) return;
  runsState.open = false;
  render();
}
