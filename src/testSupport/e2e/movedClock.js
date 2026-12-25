// Preloaded into the server (`--import`) by a journey that depends on the time
// of day. `new Date()` and `Date.now()` read the time the journey put into
// JOURNEY_CLOCK_FILE, as milliseconds ahead of the real clock. Timers keep the
// real one: a journey starts the server shortly before the moment it needs.
import { readFileSync } from 'node:fs';

const Real = globalThis.Date;
const ahead = Number(readFileSync(process.env.JOURNEY_CLOCK_FILE, 'utf8')) || 0;
globalThis.Date = class Date extends Real {
  constructor(...parts) { super(...(parts.length ? parts : [Real.now() + ahead])); }
  static now() { return Real.now() + ahead; }
};
