import test from 'node:test';
import assert from 'node:assert/strict';
import { makeSchedule } from './schedule.js';
import { ReminderScheduler } from './scheduler.js';
import { answeredTask, approveCommand, claimRun, newTask, settleRun } from './taskRecord.js';

const NOON = new Date(2026, 0, 10, 12).getTime();

function store(saved = []) {
  const file = { saved, now: NOON, fail: false, timers: 0 };
  file.open = () => new ReminderScheduler({ home: '/unused-test-home', now: () => file.now, read: async () => JSON.stringify(file.saved),
    persist: async (path, records) => { if (file.fail) throw new Error('disk full'); file.saved = structuredClone(records); },
    setTimer: () => ++file.timers, clearTimer: () => {} });
  return file;
}
const input = { title: 'Digest', prompt: 'Write the digest' };

test('tasks and reminders share a file, and neither is mistaken for the other', async () => {
  const reminder = { id: 'old', text: 'Call', chatId: 'chat', fireAt: NOON + 60_000, createdAt: '2026-01-01T00:00:00.000Z' };
  const file = store([reminder, { id: 'later-kind', kind: 'other', data: 1 }]);
  const scheduler = await file.open().start(async () => assert.fail('nothing is due'));
  assert.equal(file.timers, 1, 'only the reminder waits for its time');
  const task = await scheduler.addTask(input);
  assert.deepEqual(file.saved.slice(0, 2), [reminder, { id: 'later-kind', kind: 'other', data: 1 }], 'records of an earlier or later version are saved unchanged');
  assert.deepEqual((await scheduler.list('chat')).map(row => row.id), ['old']);
  assert.deepEqual(await scheduler.list(task.chatId), []);
  assert.equal(await scheduler.cancel(task.id, task.chatId), null, 'the reminder tool cannot remove a task');
  assert.deepEqual((await scheduler.tasks()).map(row => row.id), [task.id]);
  assert.equal(file.timers, 1);
  await scheduler.stop();
});

test('a change that is invalid or cannot be saved leaves the task as it was', async () => {
  const file = store();
  const scheduler = file.open();
  const task = await scheduler.addTask(input);
  await assert.rejects(scheduler.changeTask(task.id, row => { row.limits.runTokens = -1; }), { code: 'INVALID_TASK' });
  file.fail = true;
  await assert.rejects(scheduler.changeTask(task.id, claimRun), /disk full/);
  file.fail = false;
  assert.deepEqual(await scheduler.tasks(), [task]);
  await assert.rejects(scheduler.addTask({ title: 'No instructions' }), { code: 'INVALID_TASK' });
});

test('a task runs once at a time, and a run that was cut off waits for the user after a restart', async () => {
  const file = store();
  const first = file.open();
  const { id } = await first.addTask(input);
  await first.changeTask(id, claimRun);
  await assert.rejects(first.changeTask(id, claimRun), { code: 'TASK_RUNNING' });
  await assert.rejects(first.removeTask(id), { code: 'TASK_RUNNING' });
  const second = file.open();
  const [task] = await second.tasks();
  assert.equal(task.run, null);
  assert.equal(task.status, 'waiting');
  assert.equal(task.runs[0].outcome, 'interrupted');
  await assert.rejects(second.changeTask(id, claimRun), { code: 'TASK_NOT_READY' });
  assert.equal(await second.removeTask(id), true);
  assert.deepEqual(file.saved, []);
});

test('the daily allowance is taken before a run and corrected after it, and starts again the next day', () => {
  const task = newTask({ ...input, limits: { runTokens: 60_000, dayTokens: 100_000 } }, NOON);
  const first = claimRun(task, NOON);
  assert.equal(task.usage.tokens, 60_000);
  settleRun(task, { requestId: first.requestId, outcome: 'completed', tokens: 30_000 }, NOON);
  assert.equal(task.usage.tokens, 30_000);
  assert.equal(task.status, 'ready');
  const second = claimRun(task, NOON);
  assert.equal(settleRun(task, { requestId: first.requestId, outcome: 'completed', tokens: 0 }, NOON), false, 'a late end of an earlier run changes nothing');
  settleRun(task, { requestId: second.requestId, outcome: 'completed', tokens: 60_000 }, NOON);
  assert.throws(() => claimRun(task, NOON), { code: 'TASK_DAY_LIMIT' });
  assert.equal(claimRun(task, NOON + 86400_000).reserved, 60_000);
});

test('a task that asked waits, and keeps its times once the question is answered', () => {
  const daily = newTask({ ...input, schedule: makeSchedule({ kind: 'daily', time: '09:00' }, NOON) }, NOON);
  const ask = (task, waiting) => settleRun(task, { requestId: claimRun(task, NOON).requestId, outcome: 'needs_user', tokens: 10, waiting }, NOON);
  ask(daily);
  assert.equal(daily.status, 'waiting');
  answeredTask(daily, NOON);
  assert.equal(daily.status, 'ready');
  assert.ok(daily.nextRunAt > NOON, 'it runs again at its own time, not at once');
  const command = newTask(input, NOON);
  ask(command, [{ command: 'make', inputs: [] }]);
  answeredTask(command, NOON);
  assert.equal(command.status, 'waiting', 'an answer approves no command');
});

test('deleting the conversation removes its reminders but keeps the task, paused and without its approvals', async () => {
  const file = store([{ id: 'r', text: 'x', chatId: 'chat', fireAt: NOON + 1 }]);
  const scheduler = file.open();
  const task = await scheduler.addTask(input);
  await scheduler.changeTask(task.id, (row, now) => approveCommand(row, { command: 'make', inputs: [] }, now));
  await scheduler.cancelChat(task.chatId);
  await scheduler.cancelChat('chat');
  assert.equal(file.saved.length, 1);
  assert.equal(file.saved[0].status, 'paused');
  assert.deepEqual(file.saved[0].commands, []);
  assert.notEqual(file.saved[0].chatId, task.chatId);
});

test('a task is local to the creator and its own chat, with matching Agent, across restart and deletion', async () => {
  const { ownsTask } = await import('./taskRecord.js');
  const file = store();
  const source = { chatId: 'creator', agentId: 'owner' };
  const created = await file.open().addTask({ ...input, originChatId: source.chatId, agentId: source.agentId });
  const reopened = file.open(), [task] = await reopened.tasks();
  const chats = [source, { ...source, chatId: task.chatId }, { ...source, chatId: 'other' }, { ...source, agentId: 'other' }, {}];
  assert.deepEqual(chats.map(chat => ownsTask(task, chat)), [true, true, false, false, false]);
  const legacy = { ...task, originChatId: undefined };
  assert.deepEqual(chats.map(chat => ownsTask(legacy, chat)), [false, true, false, false, false]);
  await reopened.cancelChat(source.chatId);
  const [detached] = await file.open().tasks();
  assert.equal(ownsTask(detached, source), false);
  assert.equal(detached.chatId, created.chatId);
  assert.equal(detached.status, 'ready');
});
