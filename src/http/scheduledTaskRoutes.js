// The schedules page: what is planned, what happened, and the user's decisions
// about it. A task is created on its card in a chat (tools/builtins/scheduledTaskTool.js).
import { createRouteRegistry } from './routeRegistry.js';
import { readJsonBody, sendJson } from './transport.js';

const TASK_ID = /^task_[0-9a-f-]{36}$/i;
const ACTIONS = {
  run: (tasks, { id }) => tasks.runNow(id),
  stop: (tasks, { id, requestId }) => tasks.stopRun(id, requestId),
  pause: (tasks, { id }) => tasks.pause(id),
  resume: (tasks, { id }) => tasks.resume(id),
  delete: (tasks, { id, version }) => tasks.remove(id, version),
  'approve-command': (tasks, { id, command, version }) => tasks.approveCommand(id, command, version),
};
const CONFLICTS = new Set(['TASK_RUNNING', 'TASK_CHANGED', 'TASK_RUN_LIMIT', 'TASK_NOT_READY', 'TASK_DAY_LIMIT', 'CHAT_BUSY', 'COMMAND_NOT_WAITING', 'COMMAND_CHANGED', 'TOO_MANY_COMMANDS']);

const view = ({ id, version, agentId, title, prompt, chatId, status, pausedFor = null, schedule, nextRunAt, failures, limits, usage, commands, run, runs, createdAt, waitsForChat }) => ({
  id, version, agentId, title, prompt, chatId, status, pausedFor, schedule, nextRunAt, failures, limits, usage, createdAt,
  commands: commands.map(row => row.command), runningSince: run?.startedAt || null, runningRequestId: run?.requestId || null, waitsForChat, runs,
});

export function createScheduledTaskRoutes({ tasks, plannedCount = () => 0 }) {
  const list = async () => (await tasks.list({ reviewCommands: true })).filter(task => task.schedule).map(view);
  return createRouteRegistry([
    // The Mac app asks this before it quits with its window (desktop-app/RunMonitor.swift).
    { method: 'GET', path: '/api/scheduled-tasks/pending', auth: 'local-read', handler: ({ response }) => sendJson(response, 200, { ok: true, pending: plannedCount() }) },
    { method: 'GET', path: '/api/scheduled-tasks', auth: 'local-read', handler: async ({ response }) => sendJson(response, 200, { ok: true, tasks: await list() }) },
    { method: 'POST', path: '/api/scheduled-tasks/action', auth: 'local-write', handler: async ({ request, response }) => {
      const input = await readJsonBody(request, { maxBytes: 16_384 });
      if (!TASK_ID.test(input?.id) || !Object.hasOwn(ACTIONS, input.action)) { sendJson(response, 400, { ok: false, error: 'INVALID_TASK_ACTION', message: 'A task id and a known action are required.' }); return; }
      try {
        await ACTIONS[input.action](tasks, input);
        sendJson(response, 200, { ok: true, tasks: await list() });
      } catch (error) {
        const status = error.code === 'TASK_NOT_FOUND' ? 404 : CONFLICTS.has(error.code) ? 409 : 500;
        sendJson(response, status, { ok: false, error: error.code || 'TASK_ACTION_FAILED', message: error.message });
      }
    } },
  ]);
}
