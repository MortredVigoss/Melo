import { machineMs, setAwakeTimeout, sleptMs } from './sleepWatch.js';

// Time a turn spends waiting for the user's answer is not work time, and neither is
// the time the machine sleeps (sleepWatch.js).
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

const clockOf = budget => typeof budget?.now === 'function' ? clocks.get(budget.now) : undefined;

// The date when the clock was made plus what the machine's clock counted since: a date
// that is corrected during the run neither spends its time nor turns its clock back.
function runTime() {
  const offset = Date.now() - machineMs();
  return () => Math.floor(offset + machineMs());
}

/**
 * The clock of a run, for createRunBudget({ now }): it never runs backwards, and stands
 * still while the turn waits for the user and while the machine sleeps. `base` and
 * `slept` replace the machine's own; a base of its own knows of no sleep by itself.
 */
export function runClock(base, slept = base ? () => 0 : sleptMs) {
  const time = base || runTime(), before = slept();
  const clock = { date: base || (() => Date.now()), holds: 0, since: 0, waited: 0, last: -Infinity, slept: () => slept() - before };
  clock.awake = () => (clock.last = Math.max(clock.last, time() - clock.slept()));
  const now = () => (clock.holds ? clock.since : clock.awake()) - clock.waited;
  clocks.set(now, clock);
  return now;
}

/** The clock of the shared reducer: the one its budget is timed by. The reducer refuses a clock that runs backwards, so an ordinary clock is not passed on. */
export const reducerClock = budget => clockOf(budget) ? budget.now : runClock();

/** How long the clock of this turn has stood still so far; 0 for a budget with an ordinary clock. */
export function waitedMs(budget) {
  const clock = clockOf(budget);
  if (!clock) return 0;
  return clock.waited + (clock.holds ? clock.awake() - clock.since : 0) + clock.slept();
}

/** The date, for what lasts in real time whatever the turn does. A budget with a clock of its own answers with that. */
export const dateOf = budget => clockOf(budget)?.date() ?? budget?.now?.() ?? Date.now();

export const isWaiting = budget => (clockOf(budget)?.holds || 0) > 0;

/** Stops the clock of the turn; returns the function that lets it run again. Overlapping waits count once. */
export function holdRunClock(budget) {
  const clock = clockOf(budget);
  if (!clock) return () => {};
  if (clock.holds++ === 0) clock.since = clock.awake();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--clock.holds === 0) clock.waited += clock.awake() - clock.since;
  };
}

// While the turn waits, a timer that is due looks again after this long at the earliest.
const RECHECK_MS = 1000;

/** setTimeout for a limit of the turn: the time its clock stood still is added. Returns a cancel function. */
export function setRunTimeout(budget, expire, ms) {
  let timer, seen = waitedMs(budget);
  const start = clockOf(budget) && budget.now();
  const check = () => {
    const stood = waitedMs(budget), left = stood === seen ? 0 : ms - (budget.now() - start);
    seen = stood;
    if (isWaiting(budget)) timer = setTimeout(check, Math.max(left, RECHECK_MS));
    else if (left > 0) timer = setTimeout(check, left);
    else expire();
  };
  timer = setTimeout(check, ms);
  return () => clearTimeout(timer);
}

/**
 * Wait for the answer to one question. A turn whose run is kept for the user
 * (`context.waitsForUser`, runtime/liveRuns.js) waits without a limit and shows
 * there as waiting. Anywhere else the question expires after `ms` as before.
 * Every card passes here, so in both cases the time limit of the tool that asks
 * stands still until the question is closed (`context.holdToolClock`, tools/executor.js).
 * Returns the function that ends the wait; calling it again does nothing.
 */
export function waitForAnswer(context, { requestId, ms, expire }) {
  const resumeTool = context?.holdToolClock?.();
  const run = context?.waitsForUser;
  if (!run) {
    const cancel = setAwakeTimeout(() => { resumeTool?.(); expire(); }, ms);
    return () => { cancel(); resumeTool?.(); };
  }
  const resume = holdRunClock(context.budget);
  run.waiting(requestId);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    resume();
    resumeTool?.();
    run.answered(requestId);
  };
}
