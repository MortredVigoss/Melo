// The beat of sleepWatch.js, in a worker that does nothing else.
import { workerData } from 'node:worker_threads';
import { beatOnce } from './sleepWatch.js';

const { row, beatMs, gapMs } = workerData;
setInterval(() => beatOnce(row, { beatMs, gapMs }), beatMs);
