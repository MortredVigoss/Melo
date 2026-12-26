import { createHash, randomUUID } from 'node:crypto';
import { nextRunAt, validSchedule } from './schedule.js';
import { DEFAULT_RUN_DEADLINE_MS, DEFAULT_RUN_MAX_INPUT_TOKENS, DEFAULT_RUN_MAX_TOOL_CALLS } from '../runtime/runBudget.js';

// A task the user hands over to run while nobody is there. It lives in the same
// file as the reminders and is told apart by `kind`; a reminder has none, so the
// file of an earlier version is already valid. These functions only change the
// record they are given. ReminderScheduler loads and saves it.
export const TASK_KIND = 'task';
export const MAX_TASKS = 50;
const MAX_COMMANDS = 50, MAX_RUNS = 20;
// With less than this left for the day, a run would stop before it did anything.
const MIN_RUN_TOKENS = 20_000;
const STATUSES = ['ready', 'waiting', 'paused'];
// Runs that ended without their work, one after another, before the task is paused.
export const MAX_FAILURES = 3;
const FAILED = new Set(['failed', 'budget_exhausted', 'blocked']);
const EXHAUSTED = new Set(['BUDGET_EXHAUSTED', 'TOKEN_LIMIT', 'ROUND_LIMIT', 'DEADLINE_EXCEEDED', 'TASK_EVALUATION_LIMIT']);
const DEFAULT_LIMITS = Object.freeze({
  runTokens: DEFAULT_RUN_MAX_INPUT_TOKENS, dayTokens: DEFAULT_RUN_MAX_INPUT_TOKENS * 3,
  runMs: DEFAULT_RUN_DEADLINE_MS, toolCalls: DEFAULT_RUN_MAX_TOOL_CALLS,
});

export const isTask = record => record?.kind === TASK_KIND;
export const taskError = (code, message) => Object.assign(new Error(message), { code });

const text = value => typeof value === 'string' && value.trim() !== '';
// A user may manage the task both where they created it and in its own
// conversation. Older records have only the latter. Never infer either from
// the window selection or from arguments supplied by the model.
export const ownsTask = (task, { chatId, agentId }) => text(chatId) && text(agentId) &&
  task.agentId === agentId && (task.chatId === chatId || task.originChatId === chatId);

// Compare the persisted record at the point of change. waitsForChat is a
// transient view of the chat lane and isn't part of the stored task.
export function taskVersion({ waitsForChat, ...record }) {
  return createHash('sha256').update(JSON.stringify(record)).digest('hex');
}
const count = value => Number.isSafeInteger(value) && value >= 0;

export function validTask(task) {
  return isTask(task) && [task.id, task.title, task.prompt, task.chatId, task.agentId].every(text) &&
    (task.originChatId === undefined || text(task.originChatId)) && STATUSES.includes(task.status) && Object.keys(DEFAULT_LIMITS).every(key => count(task.limits?.[key]) && task.limits[key] > 0) &&
    Array.isArray(task.commands) && task.commands.every(row => text(row?.command) && Array.isArray(row.inputs)) &&
    (task.schedule === undefined || validSchedule(task.schedule) && (task.nextRunAt === null || Number.isFinite(task.nextRunAt)) && count(task.failures)) &&
    Array.isArray(task.runs) && text(task.usage?.day) && count(task.usage.tokens) &&
    (task.run === null || text(task.run?.requestId) && count(task.run.reserved));
}

// The user's own calendar day.
function dayOf(now) {
  const date = new Date(now);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(part => String(part).padStart(2, '0')).join('-');
}

export function newTask({ title, prompt, originChatId, agentId = 'main', limits = {}, schedule }, now = Date.now()) {
  const task = {
    kind: TASK_KIND, id: `task_${randomUUID()}`, title: String(title || '').trim(), prompt: String(prompt || '').trim(), agentId,
    // The conversation is made by the first run. Its id decides the task's folder, so it is fixed now.
    ...(originChatId ? { originChatId } : {}),
    chatId: randomUUID(), status: 'ready', limits: { ...DEFAULT_LIMITS, ...limits },
    commands: [], usage: { day: dayOf(now), tokens: 0 }, run: null, runs: [], createdAt: new Date(now).toISOString(),
    // A time that passed while the user read the card is due at once.
    ...(schedule ? { schedule, nextRunAt: validSchedule(schedule) ? nextRunAt(schedule, now) ?? now : null, failures: 0 } : {}),
  };
  if (!validTask(task)) throw taskError('INVALID_TASK', 'A task needs a title, instructions and positive limits.');
  return task;
}

/** Replaces an earlier approval of the same command, so its inputs are the ones the user saw last. */
export function approveCommand(task, { command, inputs }, now = Date.now()) {
  const others = task.commands.filter(row => row.command !== command);
  if (others.length >= MAX_COMMANDS) throw taskError('TOO_MANY_COMMANDS', `A task can have at most ${MAX_COMMANDS} approved commands.`);
  task.commands = [...others, { command, inputs, approvedAt: new Date(now).toISOString() }];
}

/** Takes the task for one run. What the run may use counts as used until it ends, so a crash cannot make it free. */
export function claimRun(task, now = Date.now()) {
  if (task.run) throw taskError('TASK_RUNNING', 'This task is already running.');
  if (task.status !== 'ready') throw taskError('TASK_NOT_READY', `This task is ${task.status} and does not run until the user continues it.`);
  const day = dayOf(now);
  const used = task.usage.day === day ? task.usage.tokens : 0;
  const reserved = Math.min(task.limits.runTokens, Math.max(0, task.limits.dayTokens - used));
  if (reserved < Math.min(MIN_RUN_TOKENS, task.limits.runTokens)) throw taskError('TASK_DAY_LIMIT', 'This task has used its allowance for today.');
  task.usage = { day, tokens: used + reserved };
  task.run = { requestId: `run_${randomUUID()}`, startedAt: new Date(now).toISOString(), reserved };
  return task.run;
}

/**
 * The same for a run whose time has come. Its next time is set in the same
 * change, so a restart at any moment finds this run taken and not due again.
 * Times missed while Melo was closed are all behind the next one: one run
 * stands for them.
 */
export function claimDueRun(task, now = Date.now()) {
  const dueAt = task.nextRunAt;
  if (!Number.isFinite(dueAt) || dueAt > now) throw taskError('TASK_NOT_DUE', 'This task is not due.');
  const run = claimRun(task, now);
  run.dueAt = dueAt;
  task.nextRunAt = nextRunAt(task.schedule, now);
  return run;
}

/** The day's allowance is used up, so what is due today waits for the first time tomorrow. */
export function waitForNextDay(task, now = Date.now()) {
  const date = new Date(now);
  const tomorrow = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
  task.runs = [{ requestId: `run_${randomUUID()}`, startedAt: date.toISOString(), finishedAt: date.toISOString(), outcome: 'day_limit', tokens: 0, waiting: [], dueAt: task.nextRunAt }, ...task.runs].slice(0, MAX_RUNS);
  task.nextRunAt = nextRunAt(task.schedule, tomorrow - 1) ?? tomorrow;
}

/** The user lets the task go on. A single run that has had its time runs now. */
export function resumeTask(task, now = Date.now()) {
  if (task.status === 'ready') return;
  task.status = 'ready';
  delete task.pausedFor;
  if (!task.schedule) return;
  task.failures = 0;
  task.nextRunAt = nextRunAt(task.schedule, now) ?? now;
}

/**
 * The user answered what the last run had asked, and the work went on in the task's conversation. The task keeps its
 * times from now on; one with a single time is done. Whatever else waits still needs the user on the schedules page.
 */
export function answeredTask(task, now = Date.now()) {
  const last = task.runs[0];
  if (task.status !== 'waiting' || last?.outcome !== 'needs_user' || last.waiting?.length) return;
  task.status = 'ready';
  if (task.schedule) task.nextRunAt = nextRunAt(task.schedule, now);
}

export function pauseTask(task) {
  task.status = 'paused';
  delete task.pausedFor;
}

/** Ends the run it was claimed for. Anything that waits, or may have been cut off halfway, needs the user before the next run. */
export function settleRun(task, { requestId, outcome, tokens, limitReason, waiting = [], error = null }, now = Date.now()) {
  const run = task.run;
  if (!run || run.requestId !== requestId) return false;
  const used = count(tokens) ? tokens : run.reserved;
  task.usage = { ...task.usage, tokens: Math.max(0, task.usage.tokens - run.reserved + used) };
  task.runs = [{ requestId, startedAt: run.startedAt, finishedAt: new Date(now).toISOString(), outcome, tokens: used, waiting,
    ...(limitReason ? { limitReason } : {}), ...(run.dueAt === undefined ? {} : { dueAt: run.dueAt }), ...(error ? { error: String(error).slice(0, 600) } : {}) }, ...task.runs].slice(0, MAX_RUNS);
  task.run = null;
  if (task.status === 'ready' && (waiting.length || ['needs_user', 'interrupted'].includes(outcome))) task.status = 'waiting';
  if (task.schedule && outcome !== 'cancelled') {
    // Saving a useful partial answer does not refund a spent allowance.
    // A normal partial result, including a no-progress stop, isn't exhaustion.
    const exhausted = outcome === 'partial' && EXHAUSTED.has(limitReason);
    task.failures = FAILED.has(outcome) || exhausted ? task.failures + 1 : 0;
    if (task.failures >= MAX_FAILURES && task.status === 'ready') { task.status = 'paused'; task.pausedFor = 'failures'; }
  }
  return true;
}

/** The process ended during a run. Nobody knows how far it came, so it is never repeated by itself. */
export function recoverTask(task, now = Date.now()) {
  if (task.run) settleRun(task, { requestId: task.run.requestId, outcome: 'interrupted' }, now);
  return task;
}

/** The user deleted the task's conversation, and its folder may be gone with it. */
export function leaveConversation(task) {
  return { ...task, chatId: randomUUID(), status: 'paused', pausedFor: 'conversation', commands: [] };
}
