import { serverText } from '../shared/serverText.js';
import { liveRunsFor } from '../runtime/liveRuns.js';
import { requestError } from '../services/chat/requestContract.js';
import { chatResponse } from './chatRoutes.js';
import { whenClientLeaves, streamRun } from './runStream.js';
import { readJsonBody, sendJson } from './transport.js';

// How long GET /api/runs?wait=1 stays open when nothing changes.
const WAIT_MS = 25_000;
const NOTICE_TEXT = { done: 'runDone', partial: 'runPartial', needs_you: 'runNeedsYou', problem: 'runProblem', reminder: 'reminderDue' };
const number = value => value === null || value === '' ? undefined : Number(value);
const identity = source => ({
  runId: source.runId || undefined, requestId: source.requestId || undefined, chatId: source.chatId || undefined,
});

/** Everything that is running, one run for a window that comes back, the stop button, and what the user has looked at. */
export async function handleRunRoutes(request, response, url) {
  const runs = liveRunsFor();
  if (url.pathname === '/api/runs' && request.method === 'GET') {
    // `after` + `wait=1`: answer when something differs from that revision. `notice`: tell what happened since that notice.
    const gone = new AbortController();
    const off = whenClientLeaves(request, response, () => gone.abort());
    const state = await runs.changes({
      after: number(url.searchParams.get('after')), notice: number(url.searchParams.get('notice')),
      waitMs: url.searchParams.get('wait') === '1' ? WAIT_MS : 0, signal: gone.signal,
    });
    off();
    if (gone.signal.aborted) return;
    const text = row => serverText(NOTICE_TEXT[row.kind], {}, row.language || undefined);
    sendJson(response, 200, { ...state,
      notices: state.notices.map(({ language, ...row }) => ({ ...row, text: text({ ...row, language }),
        // Names nothing: it can show on a locked screen.
        notification: serverText(`${NOTICE_TEXT[row.kind]}Notification`, {}, language || undefined) })),
      unread: state.unread.map(row => ({ chatId: row.chatId, notice: row.notice, kind: row.kind, requestId: row.requestId, title: row.title, text: text(row) })) });
    return;
  }
  if (url.pathname === '/api/runs/stream' && request.method === 'GET') {
    const run = runs.find(identity(Object.fromEntries(url.searchParams)));
    if (!run) throw requestError('RUN_NOT_FOUND', 'This task is no longer running.', 404);
    await streamRun(run, { request, response, present: chatResponse });
    return;
  }
  if (url.pathname === '/api/runs/stop' && request.method === 'POST') {
    // False when it had already ended, or has not arrived yet; a message that arrives after its stop is refused.
    sendJson(response, 200, { stopped: runs.stop(identity(await readJsonBody(request) || {})) });
    return;
  }
  if (url.pathname === '/api/runs/seen' && request.method === 'POST') {
    const { chatId, notice } = await readJsonBody(request) || {};
    sendJson(response, 200, { seen: runs.seen({ chatId, ...(Number.isFinite(notice) ? { notice } : {}) }) });
  }
}
