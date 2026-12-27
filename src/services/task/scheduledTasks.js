import { AsyncLocalStorage } from 'node:async_hooks';
import { answeredTask, ownsTask, pauseTask, taskError, taskVersion, waitForNextDay } from '../../reminders/taskRecord.js';
import { resolveRuntimePaths } from '../../runtime/paths.js';

// A timer that waits longer can be late by hours after the computer slept.
const LONGEST_WAIT = 60_000;
const MAX_RUNNING = 2;
// A run that could not even start is tried again after this, not at once and not never.
const RETRY_WAIT = 10_000;
// The user paused, ran or deleted the task or wrote in its conversation in the same moment, too much runs already, or Melo is closing.
const EXPECTED = new Set(['TASK_NOT_DUE', 'TASK_NOT_READY', 'TASK_RUNNING', 'TASK_NOT_FOUND', 'RUN_LIMIT', 'RUNNER_STOPPED', 'CHAT_BUSY']);

/** A command that was shortened or had a secret removed is not the command that would run, so it is not `exact`. */
export const waitingCommands = task => (task.runs[0]?.waiting || []).filter(row => row.exact).map(row => row.target);

/**
 * Starts stored tasks at their time and carries out what the user asks for on
 * the schedules page. Which run is due, and that it is taken only once, is
 * decided and saved by reminders/taskRecord.js; this only watches the clock.
 */
export function createScheduledTasks({ store, runner, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
  onError = error => process.stderr.write(`[schedule] ${error?.message || error}\n`) }) {
  const running = new Map(), heldUntil = new Map(), awaited = new Set();
  // A run belongs to nobody's turn or request, whoever made the clock look.
  const outside = AsyncLocalStorage.snapshot();
  let timer = null, watching = false, checking = null, again = false, reported = '';

  function launch(id, options) {
    // Both entry points reserve a place before invoking any asynchronous
    // runner. A due task stays due until a place opens.
    if (running.has(id)) return Promise.reject(taskError('TASK_RUNNING', 'This task is already running.'));
    if (running.size >= MAX_RUNNING) {
      if (options.due) return null;
      return Promise.reject(taskError('TASK_RUN_LIMIT', 'All scheduled task places are occupied.'));
    }
    const controller = new AbortController();
    const work = Promise.resolve().then(() => outside(() => runner.run(id, { ...options, signal: controller.signal }))).catch(error => {
      if (options.due && error.code === 'TASK_DAY_LIMIT') return store.changeTask(id, waitForNextDay);
      throw error;
    }).then(() => { heldUntil.delete(id); }, error => { if (error.code !== 'CHAT_BUSY') heldUntil.set(id, now() + RETRY_WAIT); throw error; }).finally(() => { running.delete(id); check(); });
    running.set(id, { controller, work });
    return work;
  }

  function wake(delay) {
    clearTimer(timer);
    timer = setTimer(check, Math.min(LONGEST_WAIT, Math.max(1, delay)));
    timer?.unref?.();
  }

  // A due run stays due while another turn has its conversation, which may last
  // until the user answers a card there. It takes no place from the other tasks.
  function whenFree(id, free) {
    if (awaited.has(id)) return;
    awaited.add(id);
    free.then(() => { awaited.delete(id); check(); });
  }

  async function look() {
    const waiting = (await store.tasks()).filter(task => task.status === 'ready' && !task.run && !running.has(task.id) && Number.isFinite(task.nextRunAt))
      .sort((a, b) => a.nextRunAt - b.nextRunAt);
    if (!watching) return;
    let next = Infinity;
    for (const task of waiting) {
      const startAt = Math.max(task.nextRunAt, heldUntil.get(task.id) || 0), free = runner.busy(task);
      if (startAt > now()) next = Math.min(next, startAt);
      else if (free) whenFree(task.id, free);
      else launch(task.id, { due: true })?.catch(error => { if (!EXPECTED.has(error.code)) onError(error); });
    }
    wake(next - now());
    reported = '';
  }

  /** Looks at the clock and the stored tasks. Calls made during one look share the next. */
  function check() {
    if (!watching) return;
    if (checking) { again = true; return; }
    checking = look().catch(error => {
      if (reported !== error.message) onError(error);
      reported = error.message;
      wake(LONGEST_WAIT);
    }).finally(() => { checking = null; if (again) { again = false; check(); } });
  }
  const changed = work => work.finally(check);
  async function find(id) {
    const task = (await store.tasks()).find(row => row.id === id);
    if (!task) throw taskError('TASK_NOT_FOUND', 'Task not found.');
    return task;
  }

  async function stopRun(id, requestId) {
    const run = running.get(id);
    if (!run || !requestId || (await find(id)).run?.requestId !== requestId || running.get(id) !== run)
      throw taskError('TASK_CHANGED', 'The displayed run has ended or changed. Refresh the task.');

    run.controller.abort(new DOMException('Stopped by the user.', 'AbortError'));
    await run.work.catch(() => {});
  }

  return {
    start() { watching = true; check(); },
    /** `waitsForChat` marks a task that is due and starts once its conversation is free. */
    async list({ reviewCommands = false } = {}) {
      const tasks = await store.tasks();
      // Inspect only commands the page can ask about. Never hash inputs on
      // a clock tick, in the model's list, or for a redacted command.
      if (reviewCommands) for (const task of tasks) {
        const version = taskVersion(task);
        if (task.status !== 'waiting' || task.run) { task.version = version; continue; }
        const reviews = new Map();
        for (const command of waitingCommands(task)) reviews.set(command, await runner.reviewCommand(task, command));
        for (const row of task.runs[0]?.waiting || []) if (row.exact) row.approval = reviews.get(row.target);
        task.version = version;
      }
      return tasks.map(task => ({ ...task,
        waitsForChat: task.status === 'ready' && !task.run && Number.isFinite(task.nextRunAt) && task.nextRunAt <= now() && Boolean(runner.busy(task)) }));
    },
    /** `commands` were on the card the user agreed to, so they are approved with the task. */
    async add({ commands = [], ...input }) {
      return changed(store.addTask(input, async (record, now) => {
        for (const command of commands) await runner.prepareCommand(record, command, now);
      }));
    },
    // The card grants one change to one snapshot. Check again inside the
    // store queue. A newly running task must never be stopped by an old card.
    async manageFromChat(task, action, actor, signal) {
      const version = taskVersion(task);
      const verify = current => {
        signal?.throwIfAborted();
        if (!ownsTask(current, actor) || taskVersion(current) !== version) throw taskError('TASK_CHANGED', 'The task changed. Ask again.');
      };
      if (action === 'delete') {
        if (!await store.removeTask(task.id, verify)) throw taskError('TASK_NOT_FOUND', 'Task not found.');
        heldUntil.delete(task.id);
      } else if (action === 'pause') await store.changeTask(task.id, record => { verify(record); pauseTask(record); });
      else throw taskError('INVALID_TASK_ACTION', 'Unknown action.');
    },
    pause: id => runner.pause(id),
    resume: id => changed(runner.resume(id)),
    /** A question a run had ended with was answered in its conversation. */
    async answered(chatId) {
      const task = (await store.tasks()).find(row => row.chatId === chatId && row.status === 'waiting');
      if (task) await changed(store.changeTask(task.id, answeredTask));
    },
    /** Answers when the run has started, not when it has ended. */
    async runNow(id) {
      await new Promise((started, refused) => { launch(id, { onStart: started }).catch(refused); });
    },
    stopRun,
    async remove(id, version) {
      const before = await find(id);
      const stale = () => { throw taskError('TASK_CHANGED', 'The task changed. Ask again.'); };
      if (taskVersion(before) !== version) stale();
      // Only the same run shown on the page can be stopped. Never take a
      // completed or replacement run as implicit consent to a new deletion.
      if (before.run) await stopRun(id, before.run.requestId);
      const removed = await store.removeTask(id, current => {
        if (!before.run) {
          if (taskVersion(current) !== version) stale();
          return;
        }
        if (current.runs[0]?.requestId !== before.run.requestId || current.runs[0]?.outcome !== 'cancelled') stale();
        const prior = { ...current, run: before.run, runs: before.runs, usage: before.usage };
        if (taskVersion(prior) !== version) stale();
      });
      heldUntil.delete(id);
      return removed;
    },
    /** Only a command that waits in the last run can be approved, in the words the user sees there. */
    async approveCommand(id, command, version) {
      const task = await find(id);
      if (task.status !== 'waiting' || task.run || !waitingCommands(task).includes(command)) throw taskError('COMMAND_NOT_WAITING', 'This command is not waiting.');
      if (!version) throw taskError('COMMAND_CHANGED', 'Review the latest version of the command.');
      return runner.approveCommand(id, command, version);
    },
    /** Starts nothing more. The runner stops the runs themselves. */
    async stop() {
      watching = false;
      clearTimer(timer);
      await checking;
    },
  };
}

// The one of this process and home. Only the desktop server has one; the command line does not run tasks.
const provided = new Map();
export const provideScheduledTasks = (home, tasks) => { provided.set(home, tasks); return tasks; };
export const getScheduledTasks = (home = resolveRuntimePaths().home) => provided.get(home) || null;
