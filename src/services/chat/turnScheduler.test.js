import test from 'node:test';
import assert from 'node:assert/strict';
import { chatBusy, holdChat, scheduleChatTurn } from './turnScheduler.js';

const deferred = () => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
};

test('same-chat execution stays ordered while another chat runs concurrently', async () => {
  const gate = deferred();
  const started = deferred();
  const events = [];
  const first = scheduleChatTurn({ home: '/tmp/scheduler-a', chatId: 'a' }, async () => {
    events.push('first'); started.resolve(); await gate.promise; events.push('settled');
  });
  await started.promise;
  const second = scheduleChatTurn({ home: '/tmp/scheduler-a', chatId: 'a' }, () => events.push('second'));
  await scheduleChatTurn({ home: '/tmp/scheduler-a', chatId: 'b' }, () => events.push('other'));
  assert.deepEqual(events, ['first', 'other']);
  gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(events, ['first', 'other', 'settled', 'second']);
});

test('cancelled running turn retains ownership until work settles; cancelled queued turn never executes', async () => {
  const gate = deferred();
  const started = deferred();
  const abort = new AbortController();
  const queuedAbort = new AbortController();
  let nextRan = false;
  const running = scheduleChatTurn({ home: '/tmp/scheduler-b', chatId: 'a', signal: abort.signal }, async () => {
    started.resolve(); await gate.promise;
  });
  await started.promise;
  const cancelled = scheduleChatTurn({ home: '/tmp/scheduler-b', chatId: 'a', signal: queuedAbort.signal }, () => assert.fail('cancelled turn ran'));
  const next = scheduleChatTurn({ home: '/tmp/scheduler-b', chatId: 'a' }, () => { nextRan = true; });
  const rejected = assert.rejects(running, { name: 'AbortError' });
  abort.abort();
  const queuedRejected = assert.rejects(cancelled, { name: 'AbortError' });
  queuedAbort.abort();
  await Promise.all([rejected, queuedRejected]);
  assert.equal(nextRan, false);
  gate.resolve();
  await next;
  assert.equal(nextRan, true);
});

test('a held chat goes to the turn it was held for, before turns that came meanwhile', async () => {
  const chat = { home: '/tmp/scheduler-c', chatId: 'a' }, events = [], gate = deferred();
  assert.equal(chatBusy(chat), null);
  const hold = holdChat(chat);
  assert.equal(holdChat(chat), null, 'only one can hold it');
  const user = scheduleChatTurn(chat, () => events.push('user'));
  const other = scheduleChatTurn({ ...chat, chatId: 'b', hold }, () => events.push('other chat'));
  await other;
  const held = scheduleChatTurn({ ...chat, hold }, async () => { events.push('held'); await gate.promise; });
  hold.release();
  const second = scheduleChatTurn({ ...chat, hold }, () => events.push('second use waits like any turn'));
  await new Promise(done => setImmediate(done));
  assert.deepEqual(events, ['other chat', 'held']);
  gate.resolve();
  await Promise.all([held, user, second]);
  assert.deepEqual(events, ['other chat', 'held', 'user', 'second use waits like any turn']);
  await chatBusy(chat);
  assert.equal(chatBusy(chat), null);
});

test('a hold without a turn ends when it is released, and a busy chat cannot be held', async () => {
  const chat = { home: '/tmp/scheduler-d', chatId: 'a' }, gate = deferred();
  const hold = holdChat(chat), free = chatBusy(chat);
  hold.release();
  await free;
  const turn = scheduleChatTurn(chat, async () => { await gate.promise; throw new Error('failed'); });
  assert.equal(holdChat(chat), null);
  const ended = chatBusy(chat);
  gate.resolve();
  await assert.rejects(turn, /failed/);
  await ended;
  assert.equal(chatBusy(chat), null);
});
