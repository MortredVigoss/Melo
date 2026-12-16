import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withWorkspaceWriter, trackWorkspaceWork, workspaceBlockState, clearWorkspaceBlock } from './workspaceScheduling.js';

// agent-loop-audit #3 (2026-10-16): a stuck underlying write after
// cancellation must not hold the workspace forever, and writers waiting
// for the lease must be released by their own abort signal.
test('a queued writer is released by its own abort while a predecessor holds the lease', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'melo-ws-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let releaseFirst;
  const first = withWorkspaceWriter(dir, null, () => new Promise(resolve => { releaseFirst = resolve; }));
  await new Promise(resolve => setTimeout(resolve, 10));
  const controller = new AbortController();
  const second = withWorkspaceWriter(dir, controller.signal, async () => 'second ran');
  setTimeout(() => controller.abort(new Error('user stopped')), 20);
  await assert.rejects(second, error => error.code === 'ABORTED');
  releaseFirst('done');
  assert.equal(await first, 'done');
});

test('stuck cancelled work blocks the workspace with a reason, then unblocks when it settles', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'melo-ws-'));
  t.after(async () => { await clearWorkspaceBlock(dir); await rm(dir, { recursive: true, force: true }); });
  let settleStuck;
  const stuck = new Promise(resolve => { settleStuck = resolve; });
  const controller = new AbortController();
  const member = withWorkspaceWriter(dir, controller.signal, async () => {
    trackWorkspaceWork(stuck); // a tool that ignores cancellation
    controller.abort(new Error('user stopped'));
    return 'member returned early';
  }, { drainGraceMs: 30 });
  assert.equal(await member, 'member returned early');
  const state = await workspaceBlockState(dir);
  assert.ok(state, 'workspace is marked blocked after the grace period');
  assert.equal(state.pending, 1);
  await assert.rejects(withWorkspaceWriter(dir, null, async () => 'must not run'), error => error.code === 'WORKSPACE_BLOCKED' && /still running/.test(error.message));
  settleStuck();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(await workspaceBlockState(dir), null, 'block clears itself once the stuck work settles');
  assert.equal(await withWorkspaceWriter(dir, null, async () => 'runs again'), 'runs again');
});

test('normal completion still drains pending side effects before releasing the lease', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'melo-ws-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const order = [];
  await withWorkspaceWriter(dir, null, async () => {
    trackWorkspaceWork(new Promise(resolve => setTimeout(() => { order.push('side effect'); resolve(); }, 30)));
    order.push('work returned');
  });
  await withWorkspaceWriter(dir, null, async () => { order.push('next writer'); });
  assert.deepEqual(order, ['work returned', 'side effect', 'next writer']);
  assert.equal(await workspaceBlockState(dir), null);
});

// Observe real admission to the queue instead of guessing when realpath() finishes.
function queuedWriter(dir, work) {
  const controller = new AbortController();
  const {signal} = controller;
  const joined = Promise.withResolvers();
  const add = signal.addEventListener.bind(signal);
  signal.addEventListener = (...args) => {
    add(...args);
    if (args[0] === 'abort') joined.resolve();
  };
  return {controller, joined: joined.promise, done: withWorkspaceWriter(dir, signal, work)};
}

test('aborting the last waiter preserves its live predecessor for the next writer', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'melo-ws-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const ready = Promise.withResolvers(), hold = Promise.withResolvers();
  const order = [];
  const first = withWorkspaceWriter(dir, null, async () => {
    order.push('A-start');
    ready.resolve();
    await hold.promise;
    order.push('A-end');
  });
  await ready.promise;
  const b = queuedWriter(dir, () => order.push('B'));
  await b.joined;
  b.controller.abort();
  await assert.rejects(b.done, {code:'ABORTED'});
  const c = queuedWriter(dir, () => order.push('C'));
  await c.joined;
  await new Promise(resolve => setImmediate(resolve));
  hold.resolve();
  await Promise.all([first,c.done]);
  assert.deepEqual(order, ['A-start','A-end','C']);
});

test('already queued writers recheck the block after a cancelled predecessor fails to drain', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'melo-ws-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const hold = Promise.withResolvers(), stuck = Promise.withResolvers(), ready = Promise.withResolvers();
  const controller = new AbortController();
  let calls = 0;
  const first = withWorkspaceWriter(dir, controller.signal, async () => {
    trackWorkspaceWork(stuck.promise);
    ready.resolve();
    await hold.promise;
    controller.abort();
  }, {drainGraceMs:1});
  await ready.promise;
  const next = queuedWriter(dir, () => ++calls);
  const refused = assert.rejects(next.done, {code:'WORKSPACE_BLOCKED'});
  await next.joined;
  hold.resolve();
  try {
    await Promise.all([first,refused]);
    assert.equal(calls,0);
    assert.equal((await workspaceBlockState(dir)).pending,1);
  } finally { stuck.resolve(); }
  await new Promise(resolve => setImmediate(resolve));
  await withWorkspaceWriter(dir, null, () => ++calls);
  assert.equal(calls,1);
});

test('cancellation during a normal drain starts the grace period and stale drains cannot clear a newer block', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'melo-ws-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const oldWork = Promise.withResolvers(), newWork = Promise.withResolvers();
  const controller = new AbortController(), later = new AbortController();
  const first = withWorkspaceWriter(dir, controller.signal, () => {
    trackWorkspaceWork(oldWork.promise);
    setImmediate(() => controller.abort());
    return 'released';
  }, {drainGraceMs:2});
  let timer;
  try {
    const watchdog = new Promise(resolve => { timer=setTimeout(() => resolve('stalled'),2000); });
    assert.equal(await Promise.race([first,watchdog]),'released');
    assert.equal((await workspaceBlockState(dir)).pending,1);
    await clearWorkspaceBlock(dir);
    await withWorkspaceWriter(dir, later.signal, () => {
      trackWorkspaceWork(newWork.promise);
      later.abort();
    }, {drainGraceMs:1});
    oldWork.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await workspaceBlockState(dir))?.pending,1);
  } finally {
    clearTimeout(timer);
    oldWork.resolve();
    newWork.resolve();
    await first;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(await workspaceBlockState(dir),null);
});

test('same-key reentrancy retains the outer lease and never starts an already cancelled writer', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'melo-ws-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const order = [];
  await withWorkspaceWriter(dir, null, async () => {
    order.push('outer');
    await withWorkspaceWriter(join(dir,'.'), null, () => order.push('nested'));
    await assert.rejects(withWorkspaceWriter(dir, AbortSignal.abort(), () => order.push('cancelled')), {code:'ABORTED'});
    order.push('outer-end');
  });
  await withWorkspaceWriter(dir, null, () => order.push('next'));
  assert.deepEqual(order,['outer','nested','outer-end','next']);
});

test('a detached callback cannot re-enter a lease that has already ended', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'melo-ws-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const wake = Promise.withResolvers(), ready = Promise.withResolvers(), release = Promise.withResolvers();
  const order = [];
  let oldCallback;
  await withWorkspaceWriter(dir, null, () => {
    oldCallback = wake.promise.then(() => queuedWriter(dir, () => order.push('old-callback')));
  });
  const newWriter = withWorkspaceWriter(dir, null, async () => {
    order.push('new-start');
    ready.resolve();
    await release.promise;
    order.push('new-end');
  });
  await ready.promise;
  wake.resolve();
  const old = await oldCallback;
  await Promise.race([old.joined,old.done]);
  release.resolve();
  await Promise.all([newWriter,old.done]);
  assert.deepEqual(order,['new-start','new-end','old-callback']);
});

test('nested A / B / A tracks outstanding work on A and does not pin B', async t => {
  const parent = await mkdtemp(join(tmpdir(), 'melo-lease-parent-'));
  const other = await mkdtemp(join(tmpdir(), 'melo-lease-other-'));
  t.after(() => Promise.all([parent,other].map(path=>rm(path,{recursive:true,force:true}))));
  const pending = Promise.withResolvers();
  const bReleased = Promise.withResolvers();
  let aReleased = false, deadline;
  const result = withWorkspaceWriter(parent, null, async () => {
    await withWorkspaceWriter(other, null, async () => {
      await withWorkspaceWriter(parent, null, () => { trackWorkspaceWork(pending.promise); });
    });
    bReleased.resolve();
  }).then(()=>{aReleased = true;});
  try {
    await Promise.race([bReleased.promise, new Promise((_, reject) => {
      deadline = setTimeout(() => reject(new Error('B was waiting on work dispatched under A')), 5000);
    })]);
    assert.equal(aReleased, false);
  } finally {
    clearTimeout(deadline);
    pending.resolve();
    await result;
  }
  assert.equal(aReleased, true);
});
