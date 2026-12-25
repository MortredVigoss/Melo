// When a stored task runs: once, daily, weekly or at a fixed interval. A daily
// or weekly time is the clock the user reads in the zone saved with it, so it
// keeps its hour when that zone changes to or from summer time. Everything here
// is computed from its arguments; the clock belongs to the caller.
const MINUTE = 60_000, DAY = 86_400_000;
export const MIN_INTERVAL_MINUTES = 5, MAX_INTERVAL_MINUTES = 31 * 24 * 60;
/** Monday is 1 and Sunday is 7. */
export const WEEKDAYS = Object.freeze(['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']);
const CLOCK = /^([01]?\d|2[0-3]):([0-5]\d)$/;

export const localTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const invalid = message => Object.assign(new Error(message), { code: 'INVALID_SCHEDULE' });

const clocks = new Map();
function clock(timeZone) {
  if (!clocks.has(timeZone)) clocks.set(timeZone, new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }));
  return clocks.get(timeZone);
}
function knownZone(timeZone) {
  if (typeof timeZone !== 'string' || !timeZone) return false;
  try { return Boolean(clock(timeZone)); } catch { return false; }
}

// What the clock of `timeZone` shows at `time`, written as if it were UTC.
function wallClock(time, timeZone) {
  const part = Object.fromEntries(clock(timeZone).formatToParts(time).map(row => [row.type, Number(row.value)]));
  return Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute, part.second);
}

// The moment that clock shows `wall`. An hour that occurs twice counts the first
// time; one that is skipped moves on by the length of the gap.
function momentOf(wall, timeZone) {
  const offsets = [wall - DAY, wall + DAY].map(time => wallClock(time, timeZone) - time);
  const shown = offsets.map(offset => wall - offset).filter(time => wallClock(time, timeZone) === wall);
  return shown.length ? Math.min(...shown) : wall - offsets[0];
}

export function validSchedule(schedule) {
  if (!schedule || !knownZone(schedule.timeZone)) return false;
  switch (schedule.kind) {
    case 'once': return Number.isFinite(schedule.at);
    case 'daily': return CLOCK.test(schedule.time);
    case 'weekly': return CLOCK.test(schedule.time) && Array.isArray(schedule.days) && schedule.days.length > 0 &&
      schedule.days.every(day => Number.isInteger(day) && day >= 1 && day <= 7);
    case 'interval': return Number.isFinite(schedule.from) && Number.isInteger(schedule.minutes) &&
      schedule.minutes >= MIN_INTERVAL_MINUTES && schedule.minutes <= MAX_INTERVAL_MINUTES;
    default: return false;
  }
}

/** The first run after `after`, or null when there is none. */
export function nextRunAt(schedule, after) {
  if (schedule.kind === 'once') return schedule.at > after ? schedule.at : null;
  if (schedule.kind === 'interval') {
    const step = schedule.minutes * MINUTE;
    return schedule.from + Math.max(1, Math.floor((after - schedule.from) / step) + 1) * step;
  }
  const [hours, minutes] = schedule.time.split(':').map(Number);
  const today = Math.floor(wallClock(after, schedule.timeZone) / DAY) * DAY;
  for (let day = 0; day <= 8; day++) {
    const date = today + day * DAY;
    if (schedule.kind === 'weekly' && !schedule.days.includes(new Date(date).getUTCDay() || 7)) continue;
    const time = momentOf(date + (hours * 60 + minutes) * MINUTE, schedule.timeZone);
    if (time > after) return time;
  }
  return null;
}

/** Checks what was asked for and gives it one stored form. Throws INVALID_SCHEDULE with what is missing. */
export function makeSchedule({ kind, at, time, weekdays, everyMinutes, timeZone = localTimeZone() } = {}, now = Date.now()) {
  if (!knownZone(timeZone)) throw invalid('Unknown time zone.');
  if (kind === 'once') {
    if (!Number.isFinite(at) || at <= now) throw invalid('A single run needs a time in the future.');
    return { kind, at, timeZone };
  }
  if (kind === 'interval') {
    if (!Number.isInteger(everyMinutes) || everyMinutes < MIN_INTERVAL_MINUTES || everyMinutes > MAX_INTERVAL_MINUTES) {
      throw invalid(`An interval is a whole number of minutes from ${MIN_INTERVAL_MINUTES} to ${MAX_INTERVAL_MINUTES}.`);
    }
    return { kind, minutes: everyMinutes, from: now, timeZone };
  }
  if (kind !== 'daily' && kind !== 'weekly') throw invalid('A schedule is once, daily, weekly or interval.');
  const shown = CLOCK.exec(String(time ?? '').trim());
  if (!shown) throw invalid('A daily or weekly run needs its time as HH:MM.');
  const base = { kind, time: `${shown[1].padStart(2, '0')}:${shown[2]}`, timeZone };
  if (kind === 'daily') return base;
  const days = [...new Set((Array.isArray(weekdays) ? weekdays : []).map(day => WEEKDAYS.indexOf(String(day).toLowerCase()) + 1))].sort();
  if (!days.length || days.includes(0)) throw invalid('A weekly run needs its weekdays by their English names.');
  return { ...base, days };
}
