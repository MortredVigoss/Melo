import { makeSchedule, MIN_INTERVAL_MINUTES, nextRunAt, WEEKDAYS } from '../../reminders/schedule.js';
import { ownsTask } from '../../reminders/taskRecord.js';
import { loadState } from '../../state/stateStore.js';
import { getScheduledTasks } from '../../services/task/scheduledTasks.js';
import { requestTaskScopeApproval } from '../permissions.js';
import { parseDelay } from './reminderTool.js';

const MAX_TITLE = 80, MAX_INSTRUCTIONS = 8000, MAX_COMMANDS = 10, MAX_COMMAND = 1000;
const WHERE = 'The user manages it in Customize, Scheduled tasks.';
const NOT_CREATED = {
  denied: ['PERMISSION_DENIED', 'The user did not agree to this scheduled task. Nothing was created. Do not create it again unless they ask.'],
  'no-surface': ['PERMISSION_NO_SURFACE', 'The user has to agree to a scheduled task on its card, and this channel cannot show one. Tell them to create it in the Melo desktop app.'],
  timeout: ['PERMISSION_DENIED', 'The user did not answer the card, so nothing was created.'],
};

const problem = (error, output) => ({ ok: false, error, output });
const text = (value, limit) => { const own = typeof value === 'string' ? value.trim() : ''; return own && own.length <= limit ? own : null; };

function requested({ repeat, at, weekdays, everyMinutes }, now) {
  if (repeat !== 'once') return makeSchedule({ kind: repeat, time: at, weekdays, everyMinutes }, now);
  const delay = parseDelay(at, now);
  return makeSchedule({ kind: 'once', at: delay === null ? NaN : now + delay }, now);
}

function describe({ id, title, status, schedule, nextRunAt: next, run, runs }, show) {
  const { timeZone, ...when } = schedule;
  if (when.kind === 'once') when.at = show(when.at);
  delete when.from;
  if (when.days) when.days = when.days.map(day => WEEKDAYS[day - 1]);
  return { id, title, status: run ? 'running' : status, schedule: when, timeZone, nextRun: status === 'ready' && next ? show(next) : null,
    lastRun: runs[0] ? { finishedAt: show(runs[0].finishedAt), outcome: runs[0].outcome } : null };
}

export const scheduledTaskTool = {
  id: 'scheduled_task',
  name: 'Scheduled Task',
  description: 'Work Melo does by itself at a set time; reminder only sends text. '
    + 'A run reads, writes in its own folder and runs the listed commands; the rest waits for the user.',
  category: 'utility',
  isConcurrencySafe: false,
  // create asks on a card of its own, which a saved permission must not skip.
  requiresPermission: false,
  needsUser: true,
  observesOwnLifecycle: true, // Nothing has run until the card is answered.
  capability: 'knowledgeMemory',
  parametersSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['create', 'list', 'pause', 'delete'] },
      id: { type: 'string', description: 'pause, delete' },
      title: { type: 'string' },
      instructions: { type: 'string', description: 'What each run does, complete, without the time.' },
      repeat: { type: 'string', enum: ['once', 'daily', 'weekly', 'interval'] },
      at: { type: 'string', description: 'HH:MM. once: also ISO 8601 with offset or duration.' },
      weekdays: { type: 'array', items: { type: 'string' }, description: 'English names' },
      everyMinutes: { type: 'number', description: `interval, at least ${MIN_INTERVAL_MINUTES}` },
      commands: { type: 'array', items: { type: 'string' }, description: 'Exact shell commands it needs.' },
    },
    required: ['action'],
  },
  examples: [{ action: 'list' }, { action: 'pause', id: 'task_example' }],

  effectFor: args => args?.action === 'list' ? 'read' : 'unknown',
  async run(args = {}, context = {}) {
    const tasks = getScheduledTasks(context.meloHome);
    if (!tasks) return problem('UNAVAILABLE', 'Scheduled tasks need the running Melo desktop app.');
    const language = context.config?.replyLanguage || 'en';
    const show = (value, timeZone) => new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short', ...(timeZone ? { timeZone } : {}) }).format(new Date(value));
    context.signal?.throwIfAborted();
    const actor = { chatId: context.chatId, agentId: context.agentId };
    const bound = () => actor.chatId && actor.agentId && actor.chatId === context.requestContext?.chatId &&
      actor.agentId === context.requestContext?.capabilityScope?.agentId;
    if (!bound()) return problem('NOT_FOUND', 'A bound chat and Agent are required.');
    const own = task => task.schedule && ownsTask(task, actor);
    if (args.action === 'list') {
      context.onExecutionState?.('running');
      const rows = (await tasks.list()).filter(own).map(task => describe(task, value => show(value, task.schedule.timeZone)));
      return { ok: true, output: rows.length ? JSON.stringify(rows) : 'There are no scheduled tasks.', meta: { count: rows.length } };
    }
    if (args.action === 'pause' || args.action === 'delete') {
      const task = (await tasks.list()).find(row => row.id === args.id && own(row));
      if (!task) return problem('NOT_FOUND', 'There is no scheduled task with this id. Use list.');
      if (task.run && args.action === 'delete') return problem('TASK_RUNNING', 'Stop this run in Scheduled tasks before deleting it.');
      context.onExecutionState?.('waiting');
      const answer = await requestTaskScopeApproval({ toolIds: [scheduledTaskTool.id], sseEmitter: context.sseEmitter, signal: context.signal,
        chatId: actor.chatId, context: context.requestContext, schedule: { action: args.action, title: task.title, prompt: task.prompt,
          agentId: task.agentId, when: task.schedule, status: task.run ? 'running' : task.nextRunAt === null && task.status === 'ready' ? 'finished' : task.status } });
      if (answer.decision !== 'task') return problem('PERMISSION_DENIED', 'The user did not confirm this change. The task is unchanged.');
      const state = await loadState({ home: context.meloHome });
      if (!bound() || state.settings.selectedChatId !== actor.chatId || !state.chats.some(chat => chat.id === actor.chatId)) {
        return problem('TASK_CHANGED', 'The active conversation changed. No task was changed.');
      }
      context.signal?.throwIfAborted();
      context.onExecutionState?.('running');
      try { await tasks.manageFromChat(task, args.action, actor, context.signal); }
      catch (error) {
        if (['TASK_CHANGED', 'TASK_RUNNING', 'TASK_NOT_FOUND'].includes(error.code)) return problem(error.code, error.message);
        throw error;
      }
      return { ok: true, output: `${args.action === 'pause' ? 'Paused' : 'Deleted'}: "${task.title}".${args.action === 'pause' ? ` ${WHERE}` : ''}`, meta: { id: task.id } };
    }
    if (args.action !== 'create') return problem('INVALID_ACTION', 'Unknown action.');

    const title = text(args.title, MAX_TITLE), prompt = text(args.instructions, MAX_INSTRUCTIONS);
    if (!title || !prompt) return problem('INVALID_PARAMS', `A task needs a title of at most ${MAX_TITLE} characters and instructions of at most ${MAX_INSTRUCTIONS}.`);
    const commands = [...new Set((Array.isArray(args.commands) ? args.commands : []).map(command => text(command, MAX_COMMAND)))];
    if (commands.includes(null) || commands.length > MAX_COMMANDS) return problem('INVALID_PARAMS', `A task can start with at most ${MAX_COMMANDS} commands of at most ${MAX_COMMAND} characters each.`);
    let schedule;
    try { schedule = requested(args, Date.now()); }
    catch (error) { if (error.code !== 'INVALID_SCHEDULE') throw error; return problem(error.code, error.message); }

    context.onExecutionState?.('waiting');
    const answer = await requestTaskScopeApproval({ toolIds: [scheduledTaskTool.id], sseEmitter: context.sseEmitter, signal: context.signal, chatId: context.chatId, context: context.requestContext,
      schedule: { title, prompt, when: schedule, firstRunAt: nextRunAt(schedule, Date.now()), commands } });
    if (answer.decision === 'cancelled') return { ok: false, error: 'ABORTED', output: 'Cancelled. Nothing was created.', meta: { aborted: true } };
    if (answer.decision !== 'task') return problem(...(NOT_CREATED[answer.decision] || NOT_CREATED.denied));
    context.onExecutionState?.('running');
    const task = await tasks.add({ title, prompt, originChatId: actor.chatId, agentId: actor.agentId, schedule, commands });
    return { ok: true, output: `The user agreed and the task is saved: "${title}". Next run: ${show(task.nextRunAt, schedule.timeZone)} (${schedule.timeZone}). ${WHERE}`, meta: { id: task.id, nextRunAt: task.nextRunAt } };
  },
};
