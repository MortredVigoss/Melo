import test from 'node:test';
import assert from 'node:assert/strict';
import { openLiveCommand, stopLiveCommand } from './liveCommand.js';

test('overlapping calls own separate handles, and completed lines redact across split writes', () => {
  const events = [], stopped = [];
  const start = callId => openLiveCommand({ chatId: 'a', callId, emit: (type, event) => events.push({ type, ...event }), stop: () => stopped.push(callId) });
  const a = start('a1'), b = start('a2');
  const [first, second] = events;
  try {
    a.append('Authorization: Be');
    a.append('log\n', 'stderr');
    a.append('arer privatecredentialvalue\n');
    a.append('z'.repeat(10000));
    a.append('sensitive-suffix\nlast line');
    assert.equal(stopLiveCommand('b', first.handle), false);
    assert.equal(stopLiveCommand('a', second.handle), true);
    assert.deepEqual(stopped, ['a2']);
  } finally { a.close(); b.close(); }
  const output = events.find(e => e.type === 'tool_output').text;
  assert.match(output, /log\n/);
  assert.match(output, /\[redacted\]/);
  assert.match(output, /last line/);
  assert.doesNotMatch(output, /privatecredential|sensitive-suffix/);
  assert.equal(stopLiveCommand('a', first.handle), false);
});
