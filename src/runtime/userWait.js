// Time a turn spends waiting for the user's answer is not work time.
//
// A turn that goes on without a window can meet a question nobody is there to
// answer. It then waits as long as it takes: the question never expires, and
// the limits of the turn (its deadline, a member's or a tool's own time) stand
// still meanwhile, so the turn goes on from where it was once the user answers.
// It never answers its own question; only the user or a stop ends the wait.
//
// The clock belongs to the budget of the turn. Child budgets share it
// (narrowBudget copies `now`), so one wait stops the clock of the whole turn.
const clocks = new WeakMap();

const heldMs = clock => clock.waited + (clock.holds ? clock.base() - clock.since : 0);
const clockOf = budget => typeof budget?.now === 'function' ? clocks.get(budget.now) : undefined;

/** A clock for createRunBudget({ now }) that stands still while the turn waits for the user. */
export function runClock(base = Date.now) {
  const clock = { base, holds: 0, since: 0, waited: 0 };
  const now = () => base() - heldMs(clock);
  clocks.set(now, clock);
  return now;
}

/** How long this turn has waited for the user so far; 0 for a budget with an ordinary clock. */
export function waitedMs(budget) {
  const clock = clockOf(budget);
  return clock ? heldMs(clock) : 0;
}

export const isWaiting = budget => (clockOf(budget)?.holds || 0) > 0;

/** Stops the clock of the turn; returns the function that lets it run again. Overlapping waits count once. */
export function holdRunClock(budget) {
  const clock = clockOf(budget);
  if (!clock) return () => {};
  if (clock.holds++ === 0) clock.since = clock.base();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--clock.holds === 0) clock.waited += clock.base() - clock.since;
  };
}

// While the turn waits, a timer that is due looks again after this long at the earliest.
const RECHECK_MS = 1000;

/** setTimeout for a limit of the turn: the time it waited for the user is added. Returns a cancel function. */
export function setRunTimeout(budget, expire, ms) {
  let timer, seen = waitedMs(budget);
  const arm = left => { timer = setTimeout(check, left); };
  const check = () => {
    const waited = waitedMs(budget), owed = waited - seen;
    seen = waited;
    if (isWaiting(budget)) arm(Math.max(owed, RECHECK_MS));
    else if (owed > 0) arm(Math.ceil(owed));
    else expire();
  };
  arm(ms);
  return () => clearTimeout(timer);
}

/**
 * Wait for the answer to one question. A turn whose run is kept for the user
 * (`context.waitsForUser`, runtime/liveRuns.js) waits without a limit and shows
 * there as waiting. Anywhere else the question expires after `ms` as before.
 * Returns the function that ends the wait; calling it again does nothing.
 */
export function waitForAnswer(context, { requestId, ms, expire }) {
  const run = context?.waitsForUser;
  if (!run) {
    const timer = setTimeout(expire, ms);
    return () => clearTimeout(timer);
  }
  const resume = holdRunClock(context.budget);
  run.waiting(requestId);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    resume();
    run.answered(requestId);
  };
}
