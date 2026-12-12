import test from 'node:test';
import assert from 'node:assert/strict';
import { createSearchSession, searchContext } from './searchSession.js';
import { createSharedApi } from './sharedApi.js';

function fixture() {
  const frames = new Map(), timers = new Map();
  let paints = 0, token = 0;
  function schedule(queue, callback) {
    queue.set(++token, callback);
    return token;
  }
  function run(queue) {
    for (const [id, callback] of [...queue]) {
      queue.delete(id);
      callback();
    }
  }
  const session = createSearchSession({
    requestAnimationFrame: fn => schedule(frames, fn),
    cancelAnimationFrame: id => frames.delete(id),
    setTimeout: fn => schedule(timers, fn),
    clearTimeout: id => timers.delete(id),
  }, () => paints++);
  return { session, frames, timers, frame: () => run(frames), tick: () => run(timers), paints: () => paints };
}

test('out-of-order reads including clear → new → clear cannot settle a newer search', async () => {
  const { session } = fixture();
  const reads = [];
  let aborted = 0;
  const api = createSharedApi({ getBootstrap: () => null, request: (path, { signal }) => {
    const read = Promise.withResolvers();
    reads.push(read);
    signal.addEventListener('abort', () => aborted++);
    return read.promise; // Deliberately deliver the response even after abort.
  } });
  const values = [], errors = [], finished = [];
  async function read(path) {
    const signal = session.beginRead();
    try {
      const value = await api(path, { signal });
      if (session.isCurrent(signal)) values.push(value.id);
    } catch (error) {
      if (session.isCurrent(signal)) errors.push(error.message);
    } finally {
      if (session.finishRead(signal)) finished.push(path);
    }
  }
  const first = read('/api/bootstrap');
  const second = read('/api/bootstrap?q=other');
  const third = read('/api/bootstrap');
  assert.equal(aborted, 2);
  reads[0].resolve(Response.json({ id: 'old clear' }));
  await first;
  assert.deepEqual(finished, [], 'the current request is still loading');
  reads[2].resolve(Response.json({ id: 'latest clear' }));
  await third;
  reads[1].reject(new Error('stale'));
  await second;
  assert.deepEqual(values, ['latest clear']);
  assert.deepEqual(errors, []);
  assert.deepEqual(finished, ['/api/bootstrap']);
});

test('fifty streamed groups and a terminal event publish one frame, retaining all group updates', () => {
  const f = fixture();
  let closes = 0, updates = 0;
  const stream = { url: '/api/search/files?q=fixture', close: () => closes++ };
  f.session.attach(stream);
  assert.equal(f.session.hasStream(stream.url), true);
  const group = () => {
    if (!f.session.owns(stream)) return;
    updates++;
    f.session.queuePaint();
  };
  for (let i = 0; i < 50; i++) group();
  f.session.finishStream(stream);
  f.session.finishStream(stream);
  group();
  assert.equal(closes, 1);
  assert.equal(updates, 50);
  assert.equal(f.frames.size, 1);
  f.frame();
  assert.equal(f.paints(), 1);
  assert.equal(f.session.hasStream(stream.url), false);
});

test('changing project, leaving search or hiding the page invalidates pending work', () => {
  const page = id => ({ settings: { activeView: 'search', selectedProjectId: id } });
  assert.notEqual(searchContext(page('alpha')), searchContext(page('beta')));
  assert.equal(searchContext(page(null)), '');
  assert.equal(searchContext({ settings: { activeView: 'chat' } }), null);
  assert.equal(searchContext({ ...page('old'), activeProject: { id: 'current' } }), 'current');
  const f = fixture();
  let reads = 0, closed = 0;
  const signal = f.session.beginRead();
  const old = { url: 'alpha', close: () => closed++ };
  f.session.attach(old);
  f.session.queuePaint();
  f.session.schedule(() => reads++);
  f.session.invalidate();
  f.session.invalidate();
  f.tick();
  f.frame();
  assert.equal(signal.aborted, true);
  assert.equal(f.session.finishRead(signal), false);
  assert.equal(f.session.owns(old), false);
  assert.equal(closed, 1);
  assert.equal(reads, 0);
  assert.equal(f.paints(), 0);
  const next = { url: 'beta', close: () => closed++ };
  f.session.attach(next);
  f.session.finishStream(old);
  assert.equal(f.session.owns(next), true);
  f.session.queuePaint();
  f.frame();
  assert.equal(f.paints(), 1);
});

test('debounced input reads only the latest query and immediate clear cancels the timer', () => {
  const f = fixture(), reads = [];
  for (const query of ['a', 'ab', 'abc']) f.session.schedule(() => reads.push(query));
  assert.equal(f.timers.size, 1);
  f.tick();
  assert.deepEqual(reads, ['abc']);
  f.session.schedule(() => reads.push('obsolete'));
  f.session.beginRead();
  f.tick();
  assert.deepEqual(reads, ['abc']);
});
