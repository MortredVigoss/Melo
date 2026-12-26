import test from 'node:test';
import assert from 'node:assert/strict';
import { withModelRetry } from './modelRetry.js';
import { emptyFailure, httpFailure, requestFailure, streamFailure } from '../providers/requestFailure.js';

const overloaded = () => httpFailure('overloaded', { status: 503, headers: new Headers() });
const pause = async () => {};

test('what a broken attempt had shown is taken back before the next one', async () => {
  const shown = [], events = [];
  let attempts = 0;
  const send = withModelRetry(async options => {
    assert.equal(options.retryFailed, false, 'the layer below does not repeat it as well');
    assert.equal(options.retryAttempt, attempts);
    if (attempts++) { options.onDelta({ delta: '完整', text: '完整' }); return '完整'; }
    options.onExecutionEvent({ id: 'search', status: 'running' });
    options.onDelta({ delta: '半', text: '半' });
    const error = streamFailure('broke off');
    assert.equal(options.willRetry(error), true);
    throw error;
  }, { pause });
  assert.equal(await send({ onDelta: chunk => shown.push(chunk), onExecutionEvent: event => events.push(event.status) }), '完整');
  assert.deepEqual(shown, [{ delta: '半', text: '半' }, { delta: '', text: '', restart: true }, { delta: '完整', text: '完整' }]);
  assert.deepEqual(events, ['running', 'interrupted']);
});

test('it stops after the last attempt, on a final answer, for a stop, and where a caller must not wait', async () => {
  const count = async (failure, options = {}, host = {}) => {
    let attempts = 0;
    await assert.rejects(withModelRetry(async () => { attempts++; throw failure(); }, { pause, ...host })(options));
    return attempts;
  };
  assert.equal(await count(overloaded), 3);
  assert.equal(await count(() => emptyFailure('nothing')), 3);
  assert.equal(await count(() => httpFailure('no quota', { status: 429, headers: new Headers() }, { error: { code: 'insufficient_quota' } })), 1);
  assert.equal(await count(() => new Error('a fault of our own')), 1);
  assert.equal(await count(overloaded, { retryFailed: false }), 1);
  assert.equal(await count(overloaded, {}, { remainingMs: () => 1000 }), 1);
  assert.equal(await count(overloaded, {}, { applies: () => false }), 1);
  const stopped = new AbortController(); stopped.abort(new Error('stop'));
  assert.equal(await count(overloaded, { signal: stopped.signal }), 1);
});

test('a limit that stops the next attempt does not hide what went wrong', async () => {
  for (const code of ['BUDGET_EXCEEDED', 'BUDGET_EXHAUSTED']) {
    let attempts = 0;
    await assert.rejects(withModelRetry(async () => { throw attempts++ ? Object.assign(new Error('limit'), { code }) : overloaded(); }, { pause })({}), /overloaded/);
  }
  await assert.rejects(withModelRetry(async () => { throw Object.assign(new Error('limit'), { code: 'BUDGET_EXHAUSTED' }); }, { pause })({}), /limit/);
});

test('a stop while waiting for the next attempt ends it', async () => {
  const stop = new AbortController();
  let attempts = 0;
  const pending = withModelRetry(async () => { attempts++; setTimeout(() => stop.abort(new Error('stopped')), 10); throw overloaded(); })({ signal: stop.signal });
  await assert.rejects(pending, /stopped/);
  assert.equal(attempts, 1);
});

test('the facts of a failure come from the transport, not from its message', () => {
  assert.deepEqual(httpFailure('x', { status: 429, headers: new Headers({ 'retry-after': '3' }) }, { error: { code: 'rate_limit_exceeded', type: 'requests' } }).failure,
    { kind: 'http', status: 429, codes: ['rate_limit_exceeded', 'requests'], retryAfterMs: 3000 });
  assert.equal(streamFailure('x', { error: { code: 502 } }).failure.status, 502, 'a gateway reports the status inside the stream');
  assert.deepEqual(requestFailure(new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'ECONNRESET' }) })), { kind: 'network', codes: ['ECONNRESET'] });
  assert.equal(requestFailure(new TypeError('terminated', { cause: Object.assign(new Error('x'), { code: 'UND_ERR_BODY_TIMEOUT' }) })).kind, 'stalled');
  assert.equal(requestFailure(new DOMException('x', 'AbortError')), null);
  assert.equal(requestFailure(new Error('overloaded 503')), null);
});

test('when the usage limits refuse another attempt, the failure of the service is what is reported', async () => {
  const refused = Object.assign(new Error('unknown usage'), { code: 'BUDGET_UNKNOWN' });
  let attempts = 0;
  await assert.rejects(withModelRetry(async () => { throw attempts++ ? refused : overloaded(); }, { pause })({}), /overloaded/);
  assert.equal(attempts, 2);
  await assert.rejects(withModelRetry(async () => { throw refused; }, { pause })({}), refused, 'a first request that is refused says so');
});
