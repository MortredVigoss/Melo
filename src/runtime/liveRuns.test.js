import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveRuns, MELO_CLOSING } from './liveRuns.js';

const collect = () => { const seen = []; return { seen, on: (event, payload) => seen.push([event, payload]) }; };
// A run whose work ends as soon as it is told to stop.
function open(runs, id, options = {}) {
  let handle;
  handle = runs.open({ chatId: `chat-${id}`, requestId: id, title: `Task ${id}`, limited: true, stop: error => queueMicrotask(() => handle.finish({ error })), ...options });
  return handle;
}

test('a window that arrives late gets the state of the run, then every new event', async () => {
  const runs = createLiveRuns(), run = open(runs, 'a'), early = collect(), late = collect();
  const leave = runs.watch(run.run, early.on);
  run.emit('started', { runId: 'r' });
  run.emit('delta', { delta: 'Hel', text: 'Hel' });
  run.emit('tool_calls_start', { calls: [{ id: 'one' }, { id: 'two' }] });
  run.emit('tool_calls_done', { results: [{ id: 'one' }] });
  run.emit('tool_permission', { requestId: 'open' });
  run.emit('tool_permission', { requestId: 'settled' });
  run.answered('settled');
  run.emit('delta', { delta: 'Bye' });
  run.emit('delta', { delta: ' now' });
  leave();
  runs.watch(run.run, late.on);
  assert.deepEqual(late.seen, [
    ['started', { runId: 'r' }],
    ['tool_calls_start', { calls: [{ id: 'two' }] }],
    ['tool_permission', { requestId: 'open' }],
    ['delta', { delta: '', text: 'Bye now' }],
  ]);
  run.emit('delta', { delta: '!' });
  assert.deepEqual(late.seen.at(-1), ['delta', { delta: '!' }]);
  assert.equal(early.seen.length, 8, 'a window that left hears nothing more');
  run.finish({ result: { ok: true } });
  assert.deepEqual(await run.run.done, { result: { ok: true }, stopped: false });
  assert.equal(runs.find({ requestId: 'a', chatId: 'chat-a' }).outcome.result.ok, true, 'the result stays for a window that reconnects');
  assert.deepEqual(runs.snapshot().runs, []);
});

test('only so many runs at once, and a task that starts by itself is not refused', () => {
  const runs = createLiveRuns({ limit: 2 });
  const first = open(runs, 'a'); open(runs, 'b');
  assert.throws(() => open(runs, 'c'), { code: 'RUN_LIMIT', statusCode: 429 });
  open(runs, 'timed', { kind: 'task', limited: false });
  assert.deepEqual(runs.snapshot().runs.map(run => run.kind), ['chat', 'chat', 'task']);
  first.finish({ result: {} });
  assert.throws(() => open(runs, 'c'), { code: 'RUN_LIMIT' });
});

test('a stop ends the run, also when it overtakes the message', async () => {
  const runs = createLiveRuns(), run = open(runs, 'a');
  assert.equal(runs.stop({ chatId: 'other', requestId: 'a' }), false, 'the request of another chat');
  assert.equal(runs.stop({ chatId: 'chat-a', requestId: 'a' }), true);
  assert.equal(runs.snapshot().runs[0].status, 'stopping');
  const outcome = await run.run.done;
  assert.deepEqual([outcome.stopped, outcome.error.name], [true, 'AbortError']);
  assert.deepEqual(runs.snapshot({ notice: 0 }).notices, [], 'the user knows what they stopped');
  assert.equal(runs.stop({ chatId: 'chat-b', requestId: 'b' }), false);
  assert.equal((await open(runs, 'b').run.done).stopped, true);
});

test('a waiting run and its end are told once, in order, to a reader that keeps its place', async () => {
  const runs = createLiveRuns(), run = open(runs, 'a');
  const start = runs.snapshot();
  assert.deepEqual(start.notices, []);
  const changed = runs.changes({ after: start.revision, notice: start.notice, waitMs: 5_000 });
  run.waiting('q1'); run.waiting('q2');
  const waiting = await changed;
  assert.equal(waiting.runs[0].status, 'waiting');
  assert.deepEqual(waiting.notices.map(row => row.kind), ['needs_you']);
  run.answered('q1'); run.answered('q2');
  assert.equal(runs.snapshot().runs[0].status, 'running');
  run.finish({ result: {}, failed: true });
  assert.deepEqual(runs.snapshot({ notice: waiting.notice }).notices.map(row => [row.kind, row.chatId, row.title]), [['problem', 'chat-a', 'Task a']]);
  const quiet = runs.snapshot();
  assert.equal((await runs.changes({ after: quiet.revision, waitMs: 20 })).revision, quiet.revision, 'nothing happened: the same state after the wait');
});

test('a quit ends every run with its own reason and takes no new one', async () => {
  const runs = createLiveRuns(), run = open(runs, 'a'), before = runs.snapshot();
  const reader = runs.changes({ after: before.revision, waitMs: 60_000 });
  await runs.close();
  assert.equal((await run.run.done).error.code, MELO_CLOSING);
  assert.ok((await reader).revision > before.revision, 'a waiting reader does not hold the quit up');
  assert.throws(() => open(runs, 'b'), { code: MELO_CLOSING });
});

test('what happened in a conversation stays unread until the user looks there', () => {
  const runs = createLiveRuns(), start = runs.snapshot();
  const unread = () => runs.snapshot().unread.map(row => [row.chatId, row.kind]);
  const run = open(runs, 'a'), other = open(runs, 'b'), quiet = open(runs, 'c', { notify: false });
  run.waiting('q'); other.waiting('q');
  assert.deepEqual(unread(), [['chat-a', 'needs_you'], ['chat-b', 'needs_you']]);
  run.answered('q');
  assert.deepEqual(unread(), [['chat-b', 'needs_you']], 'an answered question needs nobody');
  runs.stop({ runId: other.run.runId });
  other.finish({});
  quiet.finish({ result: {} });
  assert.deepEqual(unread(), []);

  run.finish({ result: {} });
  const done = runs.snapshot().unread[0].notice;
  assert.equal(runs.snapshot().unread[0].requestId, 'a', 'a window can tell whether it has shown this reply');
  runs.announce({ kind: 'reminder', id: 'r', chatId: 'chat-a', title: 'Due' });
  assert.deepEqual(unread(), [['chat-a', 'reminder']], 'one mark for a conversation, the newest');
  assert.equal(runs.seen({ chatId: 'chat-a', notice: done }), false, 'it came after that look');
  assert.deepEqual(runs.snapshot().notices.map(row => row.kind), ['reminder'], 'a first reader is told what is due, not what ran before');
  assert.equal(runs.seen({ chatId: 'chat-a' }), true);
  assert.equal(runs.seen({ chatId: 'chat-a' }), false);
  assert.deepEqual([unread(), runs.snapshot().notices], [[], []]);
  assert.deepEqual(runs.snapshot({ notice: start.notice }).notices.map(row => row.kind), ['needs_you', 'needs_you', 'done', 'reminder'], 'a reader that keeps its place misses nothing');
});

test('partial results and an outstanding question never generate a completed notice', () => {
  const runs = createLiveRuns();
  open(runs, 'a').finish({ partial: true });
  open(runs, 'b').finish({ partial: true, needsUser: true });
  open(runs, 'c').finish({ partial: true, stopped: true });
  open(runs, 'd').finish({ failed: true });
  assert.deepEqual(runs.snapshot({ notice: 0 }).notices.map(row => row.kind), ['partial', 'needs_you', 'problem']);
});

test('rejoining a revised answer starts with the current snapshot, never an earlier prefix',async()=>{
  const runs=createLiveRuns(), handle=open(runs,'revisions'), late=collect();
  handle.emit('delta',{draftVersion:1,text:'old',delta:'old'});
  handle.emit('delta',{draftVersion:2,delta:'r'});
  handle.emit('delta',{draftVersion:2,delta:'2'});
  const leave=runs.watch(handle.run,late.on);
  assert.deepEqual(late.seen,[['delta',{draftVersion:2,text:'r2',delta:''}]]);
  leave();
  handle.finish({result:{}});
  await handle.run.done;
});
