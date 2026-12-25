import { remainingMs } from './runBudget.js';
import { isWaiting, waitedMs } from './userWait.js';

// A routing decision may extend a root budget after the turn has started.
// Recheck that extension at the old deadline; never reset elapsed time. Time the
// turn waits for the user does not count (userWait.js).
export function runDeadline(budget, { maxMs, now = () => performance.now(), setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const controller = new AbortController();
  const start = now(), originalDeadline = budget?.deadlineAt;
  const waitedBefore = waitedMs(budget);
  const originalRemaining = budget ? remainingMs(budget) : maxMs;
  let timer;
  const schedule = () => {
    const extension = budget ? Math.max(0, budget.deadlineAt - originalDeadline) : 0;
    const left = Math.min(maxMs, originalRemaining + extension) - (now() - start - (waitedMs(budget) - waitedBefore));
    if (left <= 0) { controller.abort(new DOMException('The turn reached its deadline.', 'TimeoutError')); return; }
    timer = setTimer(schedule, Math.max(isWaiting(budget) ? 1000 : 1, Math.ceil(left)));
    timer?.unref?.();
  };
  schedule();
  return { signal: controller.signal, dispose: () => clearTimer(timer) };
}
