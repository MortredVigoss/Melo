import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunBudget, narrowBudget, remainingMs } from './runBudget.js';
import { runDeadline } from './runDeadline.js';
import { holdRunClock, runClock, setRunTimeout, waitForAnswer, waitedMs } from './userWait.js';

test('the clock of a turn stands still while it waits for the user, for its children as well', () => {
  let time = 1_000_000;
  const budget = createRunBudget({ now: runClock(() => time), overrides: { deadlineMs: 60_000 } });
  const member = narrowBudget(budget, { deadlineMs: 30_000 });
  time += 10_000;
  const first = holdRunClock(member), second = holdRunClock(budget);
  time += 3_600_000;
  assert.equal(remainingMs(budget), 50_000);
  first();
  time += 3_600_000;
  assert.equal(remainingMs(member), 20_000, 'two questions at once: the wait lasts until both are answered');
  second(); second();
  assert.equal(waitedMs(budget), 7_200_000);
  time += 5_000;
  assert.equal(remainingMs(budget), 45_000);
  assert.equal(waitedMs(createRunBudget({})), 0, 'an ordinary clock is left alone');
});

test('timers of the turn leave out the wait', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  // Step by step: one long tick would run every timer at its end.
  const pass = ms => { for (let left = ms; left > 0; left -= 500) t.mock.timers.tick(500); };
  const budget = createRunBudget({ now: runClock(() => Date.now()), overrides: { deadlineMs: 60_000 } });
  let expired = 0;
  setRunTimeout(budget, () => { expired++; }, 10_000);
  const deadline = runDeadline(budget, { maxMs: 60_000, now: () => Date.now() });
  pass(5_000);
  const answered = holdRunClock(budget);
  pass(600_000);
  assert.deepEqual([expired, deadline.signal.aborted], [0, false]);
  answered();
  pass(4_000);
  assert.equal(expired, 0);
  pass(2_000);
  assert.equal(expired, 1);
  assert.equal(deadline.signal.aborted, false);
  pass(50_000);
  assert.equal(deadline.signal.aborted, true);
});

test('a question of a kept run never expires; any other question does', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  let expired = 0;
  const expire = () => { expired++; };
  waitForAnswer({}, { requestId: 'plain', ms: 1_000, expire });
  t.mock.timers.tick(1_000);
  assert.equal(expired, 1);
  const seen = [];
  const budget = createRunBudget({ now: runClock(() => Date.now()) });
  const end = waitForAnswer({ budget, waitsForUser: { waiting: id => seen.push(`waiting ${id}`), answered: id => seen.push(`answered ${id}`) } }, { requestId: 'kept', ms: 1_000, expire });
  t.mock.timers.tick(86_400_000);
  assert.equal(expired, 1);
  end(); end();
  assert.deepEqual(seen, ['waiting kept', 'answered kept']);
  assert.equal(waitedMs(budget), 86_400_000);
});
