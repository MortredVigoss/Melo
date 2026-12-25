// The one place that shows everything Melo is running (docs/background-runs-20261225.md).
// The background service owns the runs. This feature reads the list, stops a run,
// hands the list to the chat feature, and says when a run ended out of sight.
import { t } from '../../i18n.js';
import { runsState, resetRunsState } from './state.js';
import { bindRunsContext, runsApi, render, bgRender, notify, refreshBootstrap, chatInView, followRuns, settledHere, sendingHere, pageIdle } from './context.js';

// Something runs: soon enough to follow it. Nothing runs: only a task that started elsewhere can appear.
const BUSY_MS = 3000, IDLE_MS = 15_000;

export function installRunsController(context) {
  bindRunsContext(context);
  resetRunsState();
}

function schedule() {
  clearTimeout(runsState.timer);
  runsState.timer = null;
  if (pageIdle()) return;
  runsState.timer = setTimeout(refreshRuns, runsState.runs.length ? BUSY_MS : IDLE_MS);
  runsState.timer?.unref?.();
}

const signature = runs => runs.map(run => `${run.runId}:${run.status}`).join();

/** Reads the list now. A failed read keeps the last list and is repeated later. */
export async function refreshRuns() {
  const state = runsState;
  if (state.reading || pageIdle()) return;
  state.reading = true;
  try {
    const { runs = [], notice, notices = [] } = await runsApi.list(state.notice);
    if (state !== runsState) return;
    const before = state.runs, live = new Set(runs.map(run => run.runId));
    state.runs = runs;
    state.notice = notice || state.notice;
    for (const id of [...state.stopping]) if (!live.has(id)) state.stopping.delete(id);
    if (!runs.length) state.open = false;
    const ended = before.filter(run => !live.has(run.runId) && !settledHere(run.requestId));
    if (ended.length) await refreshBootstrap().catch(() => {});
    if (signature(before) !== signature(runs)) bgRender();
    for (const row of notices) {
      const run = [...runs, ...before].find(item => item.runId === row.runId);
      if (row.chatId !== chatInView() && !settledHere(run?.requestId)) notify({ text: t('「{title}」{state}', { title: row.title, state: row.text }) });
    }
    followRuns(runs);
  } catch { /* The service answers again, or the page's own requests say why not. */ }
  finally {
    state.reading = false;
    if (state === runsState) schedule();
  }
}

/**
 * render() hook. A reply that starts or ends here changes the list, and another
 * chat that comes into view may have a run of its own to show.
 */
export function followAfterRender() {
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
  if (runsState.runs.length) queueMicrotask(() => followRuns(runsState.runs));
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
