import { isDeepStrictEqual } from 'node:util';

// Always generate from an explicit seed, never the clock. Inputs and reports
// consist of synthetic values made here, never recordings of user requests.
export function randomBelow(seed) {
  let state = seed >>> 0;
  return bound => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return Math.floor(state / 4294967296 * bound);
  };
}

// Reduce only failures of the original property. An invalid prefix, a different
// violation or an exception in the harness is not a smaller counterexample.
export function minimize(events, check, valid = () => true) {
  const violation = check(events)?.rule;
  if (!violation) return events;
  let best = events;
  for (let width = Math.ceil(events.length / 2); width > 0; width = Math.floor(width / 2)) {
    for (let at = 0; at + width <= best.length;) {
      const smaller = best.slice(0, at).concat(best.slice(at + width));
      if (smaller.length && valid(smaller) && check(smaller)?.rule === violation) {
        best = smaller;
        at = 0;
      } else at++;
    }
  }
  return best;
}

export function mismatch(rule, expected, actual) {
  return isDeepStrictEqual(expected, actual) ? null : { rule, expected, actual };
}

export function measure(seed, replay) {
  const results = [];
  const counts = new Map();
  function record(id, observation, group = 'normal', details = {}) {
    if (replay && replay !== id) return;
    if (counts.has(id)) throw Error('Duplicate case ID ' + id);
    counts.set(id, true);
    results.push({ id, group, passed: !observation, ...(observation || {}), ...details });
  }
  function trace(id, events, check, valid, group) {
    if (replay && replay !== id) return;
    if (!valid(events)) throw Error('Invalid generated case ' + id);
    const failure = check(events);
    if (!failure) return record(id, null, group);
    const minimal = minimize(events, check, valid);
    const observed = check(minimal);
    if (observed?.rule !== failure.rule) throw Error('Non-reproducible failure ' + id);
    record(id, observed, group, { events, minimal });
  }
  function report() {
    if (!results.length) throw Error('No matching cases');
    const groups = {};
    for (const {group, passed} of results) {
      const row = groups[group] ??= { passed:0, failed:0 };
      if (passed) row.passed++;
      else row.failed++;
    }
    return { version:1, seed, groups, results, passed:results.every(r => r.passed) };
  }
  return { record, trace, report, selected:id => !replay || id === replay };
}
