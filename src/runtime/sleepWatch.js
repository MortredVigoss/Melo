// Tells the time this machine slept from the time Melo ran.
//
// The machine's own clock runs on during sleep on some systems, so no clock of the
// process can be trusted to leave it out. A worker beats at a fixed interval instead:
// a gap far longer than the interval means that nothing in the process could run.
// The beat has a thread of its own, because the main thread also falls silent while
// it computes, and that is work: it must count toward every limit.
import { Worker, isMainThread } from 'node:worker_threads';

const BEAT_MS = 2_000;
// Short of this a gap counts as running. A loaded machine may delay a beat a little.
const GAP_MS = 10_000;

/** Milliseconds of the machine's clock. All threads share it, and a corrected date does not move it. */
export const machineMs = () => Number(process.hrtime.bigint()) / 1e6;

/** The time slept, read from what the beat wrote: `row[0]` is the last beat, `row[1]` the sleep found before it, in ms. */
export function sleepReader(row, { now = machineMs, beatMs = BEAT_MS, gapMs = GAP_MS } = {}) {
  return () => {
    let beat, slept;
    // The beat writes `slept` first and `beat` last, so a pair that did not change belongs together.
    do { beat = Atomics.load(row, 0); slept = Atomics.load(row, 1); } while (beat !== Atomics.load(row, 0));
    // After a sleep this thread may wake before the beat does.
    const gap = Math.floor(now()) - Number(beat);
    return Number(slept) + (gap >= gapMs ? gap - beatMs : 0);
  };
}

/** One beat. The interval itself counts as running, so even an endless row of gaps cannot stop the clock. */
export function beatOnce(row, { now = machineMs, beatMs = BEAT_MS, gapMs = GAP_MS } = {}) {
  const at = Math.floor(now()), gap = at - Number(row[0]);
  if (gap >= gapMs) Atomics.add(row, 1, BigInt(gap - beatMs));
  Atomics.store(row, 0, BigInt(at));
}

/** Starts a beat and returns the function that reads the time slept since, in whole ms. */
export function watchSleep({ beatMs = BEAT_MS, gapMs = GAP_MS } = {}) {
  const row = new BigInt64Array(new SharedArrayBuffer(16));
  row[0] = BigInt(Math.floor(machineMs()));
  let read = sleepReader(row, { beatMs, gapMs });
  // Without its beat the watch would take everything for sleep: keep what was found and count on.
  const lost = () => { const slept = Number(Atomics.load(row, 1)); read = () => slept; };
  try {
    const worker = new Worker(new URL('./sleepBeat.js', import.meta.url), { workerData: { row, beatMs, gapMs }, execArgv: [] });
    worker.on('error', lost);
    worker.on('exit', lost);
    worker.unref();
  } catch { lost(); }
  return () => read();
}

let watch = null;

/** How long the machine has slept since the first call. One beat serves the whole process; a worker of Melo's own runs no turns and watches nothing. */
export const sleptMs = () => isMainThread ? (watch ??= watchSleep())() : 0;

/** Milliseconds of the machine's clock without the time slept, for measuring how long something ran. */
export const awakeMs = () => machineMs() - sleptMs();

/** setTimeout for a limit on work: the time the machine slept is added. Returns a cancel function. */
export function setAwakeTimeout(expire, ms, { slept = sleptMs, awake = awakeMs } = {}) {
  let timer, seen = slept();
  const start = awake();
  const check = () => {
    const total = slept();
    const left = total === seen ? 0 : ms - (awake() - start);
    seen = total;
    if (left > 0) timer = setTimeout(check, left);
    else expire();
  };
  timer = setTimeout(check, ms);
  return () => clearTimeout(timer);
}
