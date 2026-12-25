import test from 'node:test';
import assert from 'node:assert/strict';
import { makeSchedule, nextRunAt, validSchedule } from './schedule.js';

const at = iso => Date.parse(iso);
const iso = time => time === null ? null : new Date(time).toISOString();
const NOW = at('2026-01-07T00:00:00Z');

test('daily and weekly runs follow the clock of their own time zone', () => {
  const daily = makeSchedule({ kind: 'daily', time: '9:05', timeZone: 'Asia/Tokyo' }, NOW);
  assert.equal(daily.time, '09:05');
  assert.equal(iso(nextRunAt(daily, NOW)), '2026-01-07T00:05:00.000Z');
  assert.equal(iso(nextRunAt(daily, at('2026-01-07T00:05:00Z'))), '2026-01-08T00:05:00.000Z', 'a run is not its own next one');
  const weekly = makeSchedule({ kind: 'weekly', time: '23:30', weekdays: ['sunday', 'wednesday', 'sunday'], timeZone: 'America/New_York' }, NOW);
  assert.deepEqual(weekly.days, [3, 7]);
  assert.equal(iso(nextRunAt(weekly, NOW)), '2026-01-08T04:30:00.000Z', 'Wednesday there, Thursday in UTC');
  assert.equal(iso(nextRunAt(weekly, at('2026-01-08T04:30:00Z'))), '2026-01-12T04:30:00.000Z');
});

test('a change to or from summer time keeps the hour, and each day runs once', () => {
  const zone = 'Australia/Melbourne', run = (time, after) => iso(nextRunAt(makeSchedule({ kind: 'daily', time, timeZone: zone }, NOW), at(after)));
  assert.equal(run('09:00', '2026-04-04T00:00:00Z'), '2026-04-04T23:00:00.000Z');
  assert.equal(run('09:00', '2026-04-03T22:00:00Z'), '2026-04-04T23:00:00.000Z');
  assert.equal(run('02:30', '2026-04-04T00:00:00Z'), '2026-04-04T15:30:00.000Z', 'the first of the two');
  assert.equal(run('02:30', '2026-04-04T15:30:00Z'), '2026-04-05T16:30:00.000Z', 'not the second');
  assert.equal(run('02:30', '2026-10-03T00:00:00Z'), '2026-10-03T16:30:00.000Z', 'a skipped time moves on by the gap');
  assert.equal(run('02:30', '2026-10-03T16:30:00Z'), '2026-10-04T15:30:00.000Z');
});

test('missed intervals collapse into the next one, and a single run has no next', () => {
  const interval = makeSchedule({ kind: 'interval', everyMinutes: 30 }, NOW);
  assert.equal(nextRunAt(interval, NOW), NOW + 30 * 60_000);
  assert.equal(nextRunAt(interval, NOW + 100 * 60_000), NOW + 120 * 60_000);
  const once = makeSchedule({ kind: 'once', at: NOW + 1000 }, NOW);
  assert.equal(nextRunAt(once, NOW), NOW + 1000);
  assert.equal(nextRunAt(once, NOW + 1000), null);
});

test('what cannot be planned is refused, and a stored schedule is checked again', () => {
  for (const input of [{}, { kind: 'once', at: NOW }, { kind: 'daily', time: '24:00' }, { kind: 'weekly', time: '09:00', weekdays: [] }, { kind: 'weekly', time: '09:00', weekdays: ['someday'] },
    { kind: 'interval', everyMinutes: 1 }, { kind: 'interval', everyMinutes: 7.5 }, { kind: 'daily', time: '09:00', timeZone: 'Nowhere/Here' }]) {
    assert.throws(() => makeSchedule(input, NOW), { code: 'INVALID_SCHEDULE' }, JSON.stringify(input));
  }
  assert.equal(validSchedule({ kind: 'weekly', time: '09:00', days: [8], timeZone: 'UTC' }), false);
  assert.equal(validSchedule({ kind: 'daily', time: '09:00' }), false);
});
