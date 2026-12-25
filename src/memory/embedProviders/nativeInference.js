// Counts the native inference that runs in any thread of the process. A process
// or thread that ends while the native runtime computes is aborted by it, and a
// thread that must not run its event loop any more cannot wait for a message.
import { getEnvironmentData, isMainThread, setEnvironmentData } from 'node:worker_threads';

// The native runtime reports its use to Microsoft unless this is set: it keeps a database and a
// device id in the user's Library, and its reporting thread has crashed the whole process
// (2026-12-25). It reads the real environment of the process. Only the main thread can write that;
// a worker's process.env is a copy. So this module is loaded there before a worker can start.
if (isMainThread) process.env.ORT_DISABLE_TELEMETRY = '1';

const KEY = 'melo.nativeInference';
const RUNNING = 0, ENDED = 1;
// Environment data reaches every worker, and the workers of those, that starts
// after this module was loaded. All of them share this memory.
let counters = getEnvironmentData(KEY);
if (!counters) setEnvironmentData(KEY, counters = new Int32Array(new SharedArrayBuffer(8)));

/** Runs `work`, which calls the native runtime, unless the process is ending. */
export async function runNativeInference(work) {
  // Counted before the check, so endNativeInference sees it or it sees the end.
  Atomics.add(counters, RUNNING, 1);
  try {
    if (Atomics.load(counters, ENDED)) throw new Error('The process is ending');
    return await work();
  } finally {
    Atomics.sub(counters, RUNNING, 1);
    Atomics.notify(counters, RUNNING);
  }
}

/**
 * For the last moments of a process. Lets no inference start any more, in any
 * thread, and blocks the calling thread until the running one is finished.
 * Returns false if that takes longer than `limitMs`: then only SIGKILL ends the
 * process without an abort.
 */
export function endNativeInference(limitMs) {
  Atomics.store(counters, ENDED, 1);
  const deadline = Date.now() + limitMs;
  for (let running; (running = Atomics.load(counters, RUNNING)) > 0;) {
    const left = deadline - Date.now();
    if (left <= 0) return false;
    Atomics.wait(counters, RUNNING, running, left);
  }
  return true;
}
