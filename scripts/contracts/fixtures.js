import { randomBelow } from './harness.js';

function* schedules(left, history = []) {
  if (!left.length) { yield history; return; }
  for (const step of new Set(left)) {
    if (step.endsWith('-') && !history.includes(step[0] + '+')) continue;
    const next = left.slice();
    next.splice(next.indexOf(step), 1);
    yield* schedules(next, [...history, step]);
  }
}

export function validSchedule(events) {
  const opened = new Set();
  return events.every(step => {
    if (step.endsWith('-')) return opened.has(step[0]);
    if (opened.has(step[0])) return false;
    opened.add(step[0]);
    return true;
  });
}

export function* budgetCases(seed) {
  for (const extra of [[], ['A-'], ['B-']]) {
    for (const events of schedules(['A+', 'B+', 'A-', 'B-', ...extra])) {
      yield { id:'budget.' + events.join(''), events, duplicate:!!extra.length,
        quote:{A:100,B:200}, actual:{A:60,B:120} };
    }
  }
  // Hold out longer schedules including identical reservations with different
  // actual usage. Pick from valid next steps, independent of production state.
  const pick = randomBelow(seed);
  for (let i=0;i<64;i++) {
    const ready = ['A+', 'B+', 'C+'], events = [], quote = {}, actual = {};
    const duplicate = i % 2 === 1;
    const repeated = 'ABC'[pick(3)];
    while (ready.length) {
      const [step] = ready.splice(pick(ready.length),1);
      const id = step[0];
      events.push(step);
      if (step.endsWith('+')) {
        quote[id] = i % 4 < 2 ? 100 : 1 + pick(200);
        actual[id] = pick(quote[id] + 1);
        ready.push(id + '-');
        if (duplicate && id === repeated) ready.push(id + '-');
      }
    }
    yield {id:'generated.' + i, events, quote, actual, duplicate};
  }
}

// A change becomes effective when the mock receives the indicated request.
// The oracle is specified independently of the natural-language parser.
export function* imageCases() {
  for (const [size, at] of [[2,1],[3,2]]) {
    for (const [kind, change, halt] of [
      ['continue','仍然逐张处理',false],['regroup','改为合并处理',true],
      ['revoke','不要再使用工具',true],['original',null,false],
    ]) yield {id:'image.'+size+'.'+kind, kind, size, at, change, halt};
  }
}
