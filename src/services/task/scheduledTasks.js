import { AsyncLocalStorage } from 'node:async_hooks';
import { answeredTask, taskError, waitForNextDay } from '../../reminders/taskRecord.js';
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
    const controller = new AbortController();
    const work = outside(() => runner.run(id, { ...options, signal: controller.signal })).catch(error => {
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
      else if (running.size < MAX_RUNNING) launch(task.id, { due: true }).catch(error => { if (!EXPECTED.has(error.code)) onError(error); });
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

  async function stopRun(id) {
    const run = running.get(id);
    run?.controller.abort(new DOMException('Stopped by the user.', 'AbortError'));
    await run?.work.catch(() => {});
  }

  return {
    start() { watching = true; check(); },
    /** `waitsForChat` marks a task that is due and starts once its conversation is free. */
    list: async () => (await store.tasks()).map(task => ({ ...task,
      waitsForChat: task.status === 'ready' && !task.run && Number.isFinite(task.nextRunAt) && task.nextRunAt <= now() && Boolean(runner.busy(task)) })),
    /** `commands` were on the card the user agreed to, so they are approved with the task. */
    async add({ commands = [], ...input }) {
      const { id } = await store.addTask(input);
      try { for (const command of commands) await runner.approveCommand(id, command); }
      catch (error) { await store.removeTask(id); throw error; }
      return changed(find(id));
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
      if (running.has(id)) throw taskError('TASK_RUNNING', 'This task is already running.');
      await new Promise((started, refused) => { launch(id, { onStart: started }).catch(refused); });
    },
    stopRun,
    async remove(id) {
      await stopRun(id);
      heldUntil.delete(id);
      return store.removeTask(id);
    },
    /** Only a command that waits in the last run can be approved, in the words the user sees there. */
    async approveCommand(id, command) {
      if (!waitingCommands(await find(id)).includes(command)) throw taskError('COMMAND_NOT_WAITING', 'This command is not waiting.');
      return runner.approveCommand(id, command);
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
