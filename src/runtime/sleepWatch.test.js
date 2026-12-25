import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { beatOnce, setAwakeTimeout, sleepReader } from './sleepWatch.js';

const MINUTE = 60_000;

function watched() {
  let time = 1_000_000;
  const now = () => time, row = new BigInt64Array(new SharedArrayBuffer(16));
  row[0] = BigInt(time);
  const beat = () => beatOnce(row, { now }), slept = sleepReader(row, { now });
  return { slept, beat, pass: ms => { time += ms; }, run: ms => { for (let left = ms; left > 0; left -= 2_000) { time += Math.min(left, 2_000); beat(); } } };
}

test('a gap between beats is sleep, whichever thread wakes first', () => {
  const machine = watched();
  machine.run(10 * MINUTE);
  machine.pass(9_000);
  assert.equal(machine.slept(), 0, 'a late beat is not sleep');
  machine.beat();
  machine.pass(30 * MINUTE);
  assert.equal(machine.slept(), 30 * MINUTE - 2_000, 'read before the beat is back');
  machine.beat();
  assert.equal(machine.slept(), 30 * MINUTE - 2_000, 'and counted once');
  machine.run(MINUTE);
  machine.pass(5 * MINUTE);
  machine.beat();
  assert.equal(machine.slept(), 35 * MINUTE - 4_000);
});

test('the clock goes on even when every beat comes late', () => {
  const machine = watched();
  for (let i = 0; i < 100; i += 1) { machine.pass(MINUTE); machine.beat(); }
  assert.equal(100 * MINUTE - machine.slept(), 100 * 2_000, 'each beat counts for its interval');
});

test('a timer adds the time slept, and no more than that', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let slept = 0, awake = 0, expired = 0;
  const pass = ms => { awake += ms; t.mock.timers.tick(ms); };
  const start = () => setAwakeTimeout(() => { expired += 1; }, 10_000, { slept: () => slept, awake: () => awake });
  start();
  pass(4_000);
  slept = 30 * MINUTE;
  t.mock.timers.tick(6_000); // The machine is back, and its timers are due at once.
  assert.equal(expired, 0);
  pass(5_000);
  assert.equal(expired, 0);
  pass(1_000);
  assert.equal(expired, 1);
  start()();
  pass(20_000);
  assert.equal(expired, 1, 'cancelled');
});

// The same against the system: a stopped process stands for a machine that sleeps, as
// its clock runs on while none of its threads do. A main thread that computes for as
// long is not asleep.
test('a stopped process slept, a busy one did not', { timeout: 30_000, skip: process.platform === 'win32' }, async t => {
  const program = `
    import { watchSleep } from ${JSON.stringify(new URL('./sleepWatch.js', import.meta.url).href)};
    const slept = watchSleep({ beatMs: 100, gapMs: 1_000 });
    process.stdin.on('data', data => {
      if (String(data).startsWith('busy')) for (const end = performance.now() + 2_000; performance.now() < end;);
      console.log(slept());
    });
    console.log('ready');`;
  await Promise.all(['busy', 'stopped'].map(async kind => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', program], { stdio: ['pipe', 'pipe', 'inherit'] });
    t.after(() => child.kill('SIGKILL'));
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    assert.equal((await lines.next()).value, 'ready');
    await new Promise(done => setTimeout(done, 500));
    if (kind === 'stopped') {
      child.kill('SIGSTOP');
      await new Promise(done => setTimeout(done, 2_000));
      child.kill('SIGCONT');
    }
    child.stdin.write(`${kind}\n`);
    const slept = Number((await lines.next()).value);
    if (kind === 'busy') assert.equal(slept, 0, 'work of the main thread counts');
    else assert.ok(slept >= 1_500, `slept ${slept} ms`);
  }));
});
