import test from 'node:test';
import assert from 'node:assert/strict';
import { makeSchedule } from '../../reminders/schedule.js';
import { ReminderScheduler } from '../../reminders/scheduler.js';
import { approveCommand, claimDueRun, claimRun, pauseTask, resumeTask, settleRun } from '../../reminders/taskRecord.js';
import { createScheduledTasks } from './scheduledTasks.js';

// The real store and records with a clock that only the test moves. The runner
// takes and settles runs like services/task/unattendedRun.js, without a model.
const MINUTE = 60_000, START = new Date(2026, 0, 10, 8).getTime();
const settled = async () => { for (let turn = 0; turn < 30; turn++) await new Promise(done => setImmediate(done)); };

function bench({ outcome = () => 'completed', hold = false, limits } = {}) {
  const file = { saved: [], fail: false }, runs = [], errors = [];
  let now = START, timer = null, tasks, held = [];
  const chats = new Map();
  const open = () => {
    const store = new ReminderScheduler({ home: '/unused-test-home', now: () => now, setTimer: () => null, clearTimer: () => {},
      read: async () => JSON.stringify(file.saved), persist: async (path, records) => { if (file.fail) throw new Error('disk full'); file.saved = structuredClone(records); } });
    const runner = {
      async run(id, { signal, due, onStart }) {
        if (chats.has(id)) throw Object.assign(new Error('busy'), { code: 'CHAT_BUSY' });
        let run;
        await store.changeTask(id, (record, at) => { run = (due ? claimDueRun : claimRun)(record, at); });
        runs.push(id); onStart?.();
        const cut = hold && await new Promise(done => { held.push(() => done(false)); signal.addEventListener('abort', () => done(true)); });
        await store.changeTask(id, (record, at) => settleRun(record, { requestId: run.requestId, tokens: 10, outcome: cut ? 'cancelled' : outcome(runs.length) }, at));
      },
      busy: task => chats.get(task.id)?.free || null,
      pause: id => store.changeTask(id, pauseTask), resume: id => store.changeTask(id, resumeTask),
      prepareCommand: (task, command, at) => approveCommand(task, { command, inputs: [] }, at),
    };
    tasks = createScheduledTasks({ store, runner, now: () => now, onError: error => errors.push(error.message),
      setTimer: (work, delay) => { timer = { work, at: now + delay }; }, clearTimer: () => { timer = null; } });
    tasks.start();
    return settled();
  };
  return {
    file, runs, errors, open, tasks: () => tasks, add: (when, rest = {}) => tasks.add({ title: 'Digest', prompt: 'Write the digest', schedule: makeSchedule(when, now), ...(limits ? { limits } : {}), ...rest }),
    one: async () => (await tasks.list())[0],
    finish: () => { held.splice(0).forEach(end => end()); return settled(); },
    /** Lets time pass as it would: every timer that comes due on the way fires. */
    async pass(ms) {
      const end = now + ms;
      while (timer && timer.at <= end) { const { work, at } = timer; timer = null; now = Math.max(now, at); work(); await settled(); }
      now = end;
      await settled();
    },
    sleep(ms) { now += ms; },
    /** The user's turn in the conversation of a task, which lasts until the returned function is called. */
    occupy(id) { let end; chats.set(id, { free: new Promise(done => { end = done; }) }); return () => { chats.delete(id); end(); return settled(); }; },
  };
}

test('a task runs at its time, each time, and only then', async () => {
  const b = bench();
  await b.open();
  await b.add({ kind: 'interval', everyMinutes: 30 });
  await b.pass(29 * MINUTE);
  assert.equal(b.runs.length, 0);
  await b.pass(MINUTE);
  assert.equal(b.runs.length, 1);
  await b.pass(60 * MINUTE);
  assert.equal(b.runs.length, 3);
  const task = await b.one();
  assert.deepEqual(task.runs.map(run => run.outcome), ['completed', 'completed', 'completed']);
  assert.equal(task.runs[0].dueAt, START + 90 * MINUTE);
  const once = await b.add({ kind: 'once', at: START + 91 * MINUTE });
  await b.pass(200 * MINUTE);
  const after = (await b.tasks().list()).find(row => row.id === once.id);
  assert.deepEqual([after.runs.length, after.nextRunAt, after.status], [1, null, 'ready']);
});

test('what was missed while Melo was closed is made up once', async () => {
  const b = bench();
  await b.open();
  await b.add({ kind: 'interval', everyMinutes: 30 });
  await b.tasks().stop();
  b.sleep(10 * 60 * MINUTE + 5 * MINUTE);
  await b.open();
  assert.equal(b.runs.length, 1);
  assert.equal((await b.one()).nextRunAt, START + 21 * 30 * MINUTE);
  await b.pass(24 * MINUTE);
  assert.equal(b.runs.length, 1);
  await b.pass(MINUTE);
  assert.equal(b.runs.length, 2);
});

test('a restart during a run does not start it a second time, and the user can let it go on', async () => {
  const b = bench({ hold: true });
  await b.open();
  await b.add({ kind: 'daily', time: '09:00' });
  await b.pass(60 * MINUTE);
  assert.equal(b.runs.length, 1);
  await b.open(); // the first process is gone without a word
  await b.pass(48 * 60 * MINUTE);
  const task = await b.one();
  assert.equal(b.runs.length, 1);
  assert.deepEqual([task.status, task.runs[0].outcome], ['waiting', 'interrupted']);
  await b.tasks().resume(task.id);
  await b.pass(24 * 60 * MINUTE);
  assert.equal(b.runs.length, 2);
});

test('three failures in a row pause the task, and a success in between starts the count again', async () => {
  const b = bench({ outcome: count => count === 3 ? 'completed' : 'failed' });
  await b.open();
  const { id } = await b.add({ kind: 'interval', everyMinutes: 5 });
  await b.pass(300 * MINUTE);
  let task = await b.one();
  assert.equal(b.runs.length, 6, 'two failures, one success, three failures');
  assert.deepEqual([task.status, task.pausedFor], ['paused', 'failures']);
  await b.tasks().resume(id);
  task = await b.one();
  assert.deepEqual([task.status, task.pausedFor, task.failures], ['ready', undefined, 0]);
  await b.pass(5 * MINUTE);
  assert.equal(b.runs.length, 7);
});

test('a used-up day waits for the next one and is noted once', async () => {
  const b = bench({ limits: { runTokens: 10, dayTokens: 20 } });
  await b.open();
  await b.add({ kind: 'interval', everyMinutes: 60 });
  await b.pass(12 * 60 * MINUTE);
  assert.equal(b.runs.length, 2);
  assert.deepEqual((await b.one()).runs.map(run => run.outcome), ['day_limit', 'completed', 'completed']);
  await b.pass(5 * 60 * MINUTE);
  assert.equal(b.runs.length, 4, 'midnight and one o\'clock');
});

test('the user can pause, stop, run now and delete', async () => {
  const b = bench({ hold: true });
  await b.open();
  const { id, commands } = await b.add({ kind: 'interval', everyMinutes: 30 }, { commands: ['make digest'] });
  assert.deepEqual(commands.map(row => row.command), ['make digest']);
  await b.tasks().pause(id);
  await b.pass(120 * MINUTE);
  assert.equal(b.runs.length, 0);
  await assert.rejects(b.tasks().runNow(id), { code: 'TASK_NOT_READY' });
  await b.tasks().resume(id);
  await b.tasks().runNow(id);
  assert.equal(b.runs.length, 1, 'answers once the run has started');
  await assert.rejects(b.tasks().runNow(id), { code: 'TASK_RUNNING' });
  await b.tasks().stopRun(id, (await b.one()).run.requestId);
  let task = await b.one();
  assert.deepEqual([task.run, task.runs[0].outcome, task.status], [null, 'cancelled', 'ready']);
  await b.tasks().runNow(id);
  await b.tasks().remove(id, (await b.tasks().list({ reviewCommands: true }))[0].version);
  assert.deepEqual(b.file.saved, []);
});

test('two tasks run side by side and a third takes the next free place', async () => {
  const b = bench({ hold: true });
  await b.open();
  for (let index = 0; index < 3; index++) await b.add({ kind: 'once', at: START + MINUTE });
  await b.pass(MINUTE);
  assert.equal(b.runs.length, 2);
  await b.finish();
  assert.equal(b.runs.length, 3);
  await b.finish();
});

test('a task whose conversation is in use takes no place and makes up for the missed times once', async () => {
  const b = bench();
  await b.open();
  const [first, second, third] = [await b.add({ kind: 'interval', everyMinutes: 30 }), await b.add({ kind: 'interval', everyMinutes: 30 }), await b.add({ kind: 'interval', everyMinutes: 30 })];
  const waits = async () => (await b.tasks().list()).map(task => task.waitsForChat);
  const free = [b.occupy(first.id), b.occupy(second.id)];
  assert.deepEqual(await waits(), [false, false, false], 'nothing is due yet');
  await b.pass(95 * MINUTE);
  assert.deepEqual(b.runs, [third.id, third.id, third.id]);
  assert.deepEqual(await waits(), [true, true, false]);
  await assert.rejects(b.tasks().runNow(first.id), { code: 'CHAT_BUSY' });
  await free[0]();
  assert.deepEqual(b.runs.slice(3), [first.id], 'at once, without waiting for the clock');
  assert.deepEqual(await waits(), [false, true, false]);
  await b.pass(24 * MINUTE);
  assert.equal(b.runs.length, 4, 'the missed times are made up once');
  await b.pass(MINUTE);
  assert.deepEqual(b.runs.slice(4).sort(), [first.id, third.id].sort());
  await b.tasks().pause(second.id);
  await free[1]();
  assert.equal(b.runs.includes(second.id), false, 'a paused task does not start when its conversation is free');
  assert.deepEqual(b.errors, []);
});

test('a run that cannot be recorded does not start, and is tried again later', async () => {
  const b = bench();
  await b.open();
  await b.add({ kind: 'once', at: START + MINUTE });
  b.file.fail = true;
  await b.pass(MINUTE + 5000);
  assert.deepEqual([b.runs.length, b.errors], [0, ['disk full']], 'no loop');
  b.file.fail = false;
  await b.pass(MINUTE);
  assert.equal(b.runs.length, 1);
});

test('manual starts share automatic places and release them on stop and rejected starts', async () => {
  const b = bench({ hold: true });
  await b.open();
  const a = await b.add({ kind: 'once', at: START + MINUTE });
  const second = await b.add({ kind: 'once', at: START + MINUTE });
  const c = await b.add({ kind: 'once', at: START + MINUTE * 30 });
  await b.pass(MINUTE);
  assert.equal(b.runs.length, 2);
  await assert.rejects(b.tasks().runNow(c.id), { code: 'TASK_RUN_LIMIT' });
  assert.equal((await b.tasks().list()).find(t => t.id === c.id).usage.tokens, 0);
  await b.tasks().stopRun(a.id, (await b.tasks().list()).find(t=>t.id===a.id).run.requestId);
  await b.tasks().pause(a.id);
  await assert.rejects(b.tasks().runNow(a.id), { code: 'TASK_NOT_READY' });
  await b.tasks().runNow(c.id);
  await b.tasks().stopRun(second.id, (await b.tasks().list()).find(t=>t.id===second.id).run.requestId);
  await b.finish();
  assert.equal(b.runs.length, 3);
  assert.deepEqual(b.errors, []);
});

test('three manual starts in the same tick reserve only two places', async () => {
  const b = bench({ hold: true });
  await b.open();
  const tasks = await Promise.all([1, 2, 3].map(() => b.add({ kind: 'interval', everyMinutes: 60 })));
  const result = await Promise.allSettled(tasks.map(t => b.tasks().runNow(t.id)));
  assert.deepEqual(result.map(r => r.reason?.code || r.status), ['fulfilled', 'fulfilled', 'TASK_RUN_LIMIT']);
  assert.equal(b.runs.length, 2);
  await b.finish();
  await b.tasks().runNow(tasks[2].id);
  await b.finish();
  assert.equal(b.runs.length, 3);
});

test('old delete confirmations cannot remove or stop a newer scheduled run', async () => {
  const b = bench({ hold: true });
  await b.open();
  const { id } = await b.add({ kind: 'once', at: START + MINUTE });
  const before = (await b.tasks().list({ reviewCommands: true }))[0];
  await b.pass(MINUTE);
  await assert.rejects(b.tasks().remove(id, before.version), { code: 'TASK_CHANGED' });
  const [now] = await b.tasks().list({ reviewCommands: true });
  assert.ok(now.run);
  await b.tasks().remove(id, now.version);
  assert.deepEqual(b.file.saved, []);
});

test('stop is bound to the displayed run, including after it ends and is replaced', async () => {
  const b = bench({hold:true});
  await b.open();
  const {id} = await b.add({kind:'interval',everyMinutes:30});
  await b.tasks().runNow(id);
  const first = (await b.one()).run.requestId;
  await b.finish();
  await b.pass(30*MINUTE);
  const next = (await b.one()).run.requestId;
  assert.notEqual(first,next);
  for (const stale of [first,undefined,'']) await assert.rejects(b.tasks().stopRun(id,stale), {code:'TASK_CHANGED'});
  assert.equal((await b.one()).run.requestId,next);
  await b.tasks().stopRun(id,next);
  assert.equal((await b.one()).runs[0].outcome,'cancelled');
});

test('a schedule is published once, only after all commands are prepared',async()=>{
  const writes=[];
  const store = new ReminderScheduler({home:'/unused',now:()=>START,read:async()=> '[]',
    persist:async (_,tasks)=>writes.push(structuredClone(tasks))});
  let fail=true;
  const tasks=createScheduledTasks({store,runner:{
    prepareCommand:async(record,command,now)=>{
      if (fail && command==='second') throw new Error('bad input');
      approveCommand(record,{command,inputs:[]},now);
    }
  }});
  const input={title:'daily',prompt:'work',schedule:makeSchedule({kind:'once',at:START+MINUTE},START),commands:['first','second']};
  await assert.rejects(tasks.add(input));
  assert.equal(writes.length,0);
  assert.deepEqual(await store.tasks(),[]);
  fail=false;
  await tasks.add(input);
  assert.deepEqual(writes.map(items=>items[0].commands.map(c=>c.command)),[['first','second']]);
  const after = new ReminderScheduler({home:'/unused',read:async()=>JSON.stringify(writes[0])});
  assert.equal((await after.tasks())[0].commands.length,2);
});
