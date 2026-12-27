import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWriteJson } from '../storage.js';
import { resolveRuntimePaths } from '../runtime/paths.js';
import { MAX_TASKS, isTask, leaveConversation, newTask, recoverTask, taskError, validTask } from './taskRecord.js';

export const MAX_TIMER_DELAY = 2_147_483_647;

// Reminders have no `kind`. A record of another kind is kept as it is and never delivered as text.
const isReminder = record => record.kind === undefined;
// These wait for the user and are not delivered by themselves any more.
const STOPPED_REMINDER = new Set(['failed', 'paused', 'uncertain']);

// The reminders and the tasks of one home, in one file. Reminders are delivered
// from here at their time; a task is only stored here and is run by
// services/task/unattendedRun.js, outside this queue.
export class ReminderScheduler {
  constructor({ home, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
    read = readFile, persist = atomicWriteJson } = {}) {
    this.path = join(home, 'reminders.json');
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.read = read;
    this.persist = persist;
    this.records = new Map();
    this.timers = new Map();
    this.queue = Promise.resolve();
    this.loaded = false;
    this.deliver = null;
    this.stopped = false;
  }

  enqueue(fn) {
    const work = this.queue.catch(() => {}).then(fn);
    this.queue = work;
    return work;
  }

  async load() {
    if (this.loaded) return;
    let list;
    try { list = JSON.parse(await this.read(this.path, 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      list = [];
    }
    if (!Array.isArray(list)) throw new Error('Invalid reminders file. It has not been overwritten.');
    for (const item of list) {
      if (!item?.id || isReminder(item) && (!item.text || !Number.isFinite(item.fireAt)) || isTask(item) && !validTask(item)) {
        throw new Error('Invalid reminder or task record. The file has not been overwritten.');
      }
      if (!isReminder(item)) { this.records.set(item.id, isTask(item) ? recoverTask(item, this.now()) : item); continue; }
      this.records.set(item.id, { ...item, ...(item.status === 'sending' ? { status: 'uncertain', lastError: '发送时服务中断，外部结果尚未确认；请核对后取消或重新设置。' } : {}) });
    }
    this.loaded = true;
  }

  start(deliver) {
    return this.enqueue(async () => {
      await this.load();
      this.deliver = deliver;
      this.stopped = false;
      for (const record of this.records.values()) this.arm(record);
      return this;
    });
  }

  arm(record, retryDelay = 0) {
    if (!isReminder(record)) return;
    this.clearTimer(this.timers.get(record.id));
    if (this.stopped || !this.deliver || STOPPED_REMINDER.has(record.status)) return;
    // Node converts overflowing delays to 1ms. Long waits must be chunked.
    const delay = Math.min(MAX_TIMER_DELAY, Math.max(1, retryDelay, (record.nextAttemptAt || record.fireAt) - this.now()));
    const timer = this.setTimer(() => {
      this.timers.delete(record.id);
      return this.enqueue(async () => {
        const current = this.records.get(record.id);
        if (!current || this.stopped) return;
        if (current.fireAt > this.now()) return this.arm(current);
        try {
          if (current.status !== 'delivered') {
            await this.deliver({ ...current }, { beforeExternalSend: async () => {
              // Persist intent BEFORE a non-idempotent remote API request. A
              // restart after this point requires inspection, never blind resend.
              const claimed = { ...current, status: 'sending' };
              await this.persist(this.path, [...this.records.values()].map(r => r.id === current.id ? claimed : r));
              Object.assign(current, claimed);
            } });
            current.status = 'delivered';
          }
          await this.persist(this.path, [...this.records.values()].filter(r => r.id !== current.id));
          this.records.delete(current.id);
        } catch (error) {
          if (current.status === 'delivered') {
            // Retry persistence only, not delivery.
            this.arm(current, 60_000);
            return;
          }
          current.attempts = (current.attempts || 0) + 1;
          current.lastError = String(error.message || error).slice(0, 600);
          current.status = current.status === 'sending' ? 'uncertain' : error.permanent ? 'failed'
            : current.attempts >= 5 ? 'paused' : 'pending';
          current.nextAttemptAt = this.now() + Math.min(15 * 60_000, 60_000 * 2 ** (current.attempts - 1));
          try { await this.persist(this.path, [...this.records.values()]); } catch { /* durable send claim remains conservative */ }
          this.arm(current, current.nextAttemptAt - this.now());
        }
      });
    }, delay);
    timer?.unref?.();
    this.timers.set(record.id, timer);
  }

  add(record, { signal } = {}) {
    return this.enqueue(async () => {
      await this.load();
      signal?.throwIfAborted();
      if (!this.deliver || this.stopped) throw new Error('Reminder delivery is not running. Restart Melo and try again.');
      if ([...this.records.values()].filter(isReminder).length >= 100) throw new Error('Too many active reminders (max 100).');
      if (!record.chatId || !record.text || !Number.isFinite(record.fireAt)) throw new Error('Invalid reminder.');
      await this.persist(this.path, [...this.records.values(), record]);
      this.records.set(record.id, { ...record });
      this.arm(record);
      return record;
    });
  }

  list(chatId) {
    return this.enqueue(async () => {
      await this.load();
      return [...this.records.values()].filter(r => isReminder(r) && r.chatId === chatId)
        .sort((a, b) => a.fireAt - b.fireAt).map(r => ({ ...r }));
    });
  }

  cancel(id, chatId, { signal } = {}) {
    return this.enqueue(async () => {
      await this.load();
      signal?.throwIfAborted();
      const record = this.records.get(id);
      if (!record || !isReminder(record) || record.chatId !== chatId) return null;
      await this.persist(this.path, [...this.records.values()].filter(r => r.id !== id));
      this.clearTimer(this.timers.get(id));
      this.timers.delete(id);
      this.records.delete(id);
      return record;
    });
  }

  cancelChat(chatId) {
    return this.enqueue(async () => {
      await this.load();
      const bound = [...this.records.values()].filter(r => r.chatId === chatId || isTask(r) && r.originChatId === chatId);
      if (!bound.length) return;
      const kept = new Map(this.records);
      // Its reminders have nowhere to go. A task stays, paused, and gets a new conversation when the user continues it.
      for (const record of bound) {
        if (!isTask(record)) { kept.delete(record.id); continue; }
        const next = record.chatId === chatId ? leaveConversation(record) : { ...record };
        if (next.originChatId === chatId) delete next.originChatId;
        kept.set(record.id, next);
      }
      await this.persist(this.path, [...kept.values()]);
      this.records = kept;
      for (const record of bound) {
        this.clearTimer(this.timers.get(record.id));
        this.timers.delete(record.id);
      }
    });
  }

  addTask(input, prepare) {
    return this.enqueue(async () => {
      await this.load();
      if ([...this.records.values()].filter(isTask).length >= MAX_TASKS) throw taskError('TOO_MANY_TASKS', `Too many tasks (max ${MAX_TASKS}).`);
      // Prepare inside the store queue and publish a single complete version.
      // A crash during input inspection must leave no runnable skeleton.
      const now = this.now(), task = newTask(input, now);
      await prepare?.(task, now);
      if (!validTask(task)) throw taskError('INVALID_TASK', 'The new task is not valid.');
      await this.persist(this.path, [...this.records.values(), task]);
      this.records.set(task.id, task);
      return structuredClone(task);
    });
  }

  tasks() {
    return this.enqueue(async () => {
      await this.load();
      return [...this.records.values()].filter(isTask).map(task => structuredClone(task));
    });
  }

  /**
   * How many reminders and scheduled tasks are still to start by themselves.
   * It waits for no delivery that is going on: closing the window depends on it.
   */
  plannedCount() {
    return [...this.records.values()].filter(record => isReminder(record) ? !STOPPED_REMINDER.has(record.status)
      : isTask(record) && record.status === 'ready' && Number.isFinite(record.nextRunAt)).length;
  }

  /** `change` edits the task it is given. Nothing changes unless it returns and the result is valid and saved. */
  changeTask(id, change) {
    return this.enqueue(async () => {
      await this.load();
      if (!isTask(this.records.get(id))) throw taskError('TASK_NOT_FOUND', 'Task not found.');
      const task = structuredClone(this.records.get(id));
      await change(task, this.now());
      if (task.id !== id || !validTask(task)) throw taskError('INVALID_TASK', 'The changed task is not valid.');
      await this.persist(this.path, [...this.records.values()].map(record => record.id === id ? task : record));
      this.records.set(id, task);
      return structuredClone(task);
    });
  }

  removeTask(id, verify) {
    return this.enqueue(async () => {
      await this.load();
      const task = this.records.get(id);
      if (!isTask(task)) return false;
      verify?.(task);
      if (task.run) throw taskError('TASK_RUNNING', 'Stop this task before deleting it.');
      await this.persist(this.path, [...this.records.values()].filter(record => record.id !== id));
      this.records.delete(id);
      return true;
    });
  }

  async stop() {
    this.stopped = true;
    for (const timer of this.timers.values()) this.clearTimer(timer);
    this.timers.clear();
    await this.queue.catch(() => {});
  }
}

const schedulers = new Map();
export function getReminderScheduler(home = resolveRuntimePaths().home) {
  if (!schedulers.has(home)) schedulers.set(home, new ReminderScheduler({ home }));
  return schedulers.get(home);
}
