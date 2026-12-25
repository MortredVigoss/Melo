// Preloaded into the server (`--import`) by a journey that moves its clocks while it
// runs. JOURNEY_CLOCKS_FILE holds two numbers of milliseconds: how far the date is
// ahead, and how far the machine's own clock is. Both ahead by the same amount is a
// sleep on a system whose clock runs on meanwhile; the date alone is a correction.
// Every thread of the server reads the same file, and timers keep the real clock.
import { readFileSync } from 'node:fs';

const ahead = index => {
  try { return Number(readFileSync(process.env.JOURNEY_CLOCKS_FILE, 'utf8').split(' ')[index]) || 0; } catch { return 0; }
};
const Real = globalThis.Date, hrtime = process.hrtime.bigint, now = performance.now.bind(performance);
globalThis.Date = class Date extends Real {
  constructor(...parts) { super(...(parts.length ? parts : [Real.now() + ahead(0)])); }
  static now() { return Real.now() + ahead(0); }
};
process.hrtime.bigint = () => hrtime() + BigInt(ahead(1)) * 1_000_000n;
performance.now = () => now() + ahead(1);
