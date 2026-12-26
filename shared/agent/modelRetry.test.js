import test from 'node:test';
import assert from 'node:assert/strict';
import { modelRetry } from './modelRetry.js';

const http = (status, more = {}) => ({ kind: 'http', status, codes: [], ...more });

test('a failure that passes by itself is tried twice more, and a little later each time', () => {
  const first = modelRetry({ failure: http(503) }), second = modelRetry({ failure: http(503), retries: 1 });
  assert.ok(first.retry && second.retry && second.delayMs > first.delayMs);
  assert.equal(modelRetry({ failure: http(503), retries: 2 }).retry, false);
  for (const failure of [http(429), { kind: 'stream', codes: ['server_error'] }, { kind: 'empty' }, { kind: 'network', codes: ['ECONNRESET'] }, { kind: 'stalled' }]) assert.equal(modelRetry({ failure }).retry, true, JSON.stringify(failure));
  assert.equal(modelRetry({ failure: { kind: 'stalled' }, retries: 1, stalls: 1 }).retry, false, 'a silent service already cost its waiting time');
});

test('what the same request would only meet again is final', () => {
  for (const failure of [null, 'text', http(400), http(401), http(404), http(429, { codes: ['insufficient_quota'] }), http(500, { codes: ['context_length_exceeded'] }),
    { kind: 'stream', codes: ['invalid_prompt'] }, { kind: 'network', codes: ['CERT_HAS_EXPIRED'] }, { kind: 'unheard-of' }]) assert.equal(modelRetry({ failure }).retry, false, JSON.stringify(failure));
});

test('it waits as long as the service asked, unless that is too long or no time is left', () => {
  assert.equal(modelRetry({ failure: http(429, { retryAfterMs: 7000 }) }).delayMs, 7000);
  assert.equal(modelRetry({ failure: http(429, { retryAfterMs: 120000 }) }).reason, 'WAIT_TOO_LONG');
  assert.equal(modelRetry({ failure: http(503), remainingMs: 2000 }).reason, 'NO_TIME_LEFT');
});
