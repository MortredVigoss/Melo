import test from 'node:test';
import assert from 'node:assert/strict';
import { modelRetry } from './modelRetry.js';

const http = (status, more = {}) => ({ kind: 'http', status, codes: [], ...more });

test('a failure that passes by itself is tried twice more, and a little later each time', () => {
  const first = modelRetry({ failure: http(503) }), second = modelRetry({ failure: http(503), earlier: ['http'] });
  assert.ok(first.retry && second.retry && second.delayMs > first.delayMs);
  assert.equal(modelRetry({ failure: http(503), earlier: ['http', 'stream'] }).retry, false);
  for (const failure of [http(429), { kind: 'stream', codes: ['server_error'] }, { kind: 'empty' }, { kind: 'network', codes: ['ECONNRESET'] }, { kind: 'stalled' }]) assert.equal(modelRetry({ failure }).retry, true, JSON.stringify(failure));
  assert.equal(modelRetry({ failure: { kind: 'stalled' }, earlier: ['stalled'] }).retry, false, 'a silent service already cost its waiting time');
  assert.equal(modelRetry({ failure: { kind: 'stalled' }, earlier: ['http'] }).retry, true);
});

test('what the same request would only meet again is final', () => {
  for (const failure of [null, 'text', http(400), http(401), http(404), http(429, { codes: ['insufficient_quota'] }), http(500, { codes: ['context_length_exceeded'] }),
    { kind: 'stream', codes: ['invalid_prompt'] }, { kind: 'network', codes: ['CERT_HAS_EXPIRED'] }, { kind: 'unheard-of' }]) assert.equal(modelRetry({ failure }).retry, false, JSON.stringify(failure));
});

test('an account that is used up is told from a limit of the moment, whatever the service calls it', () => {
  for (const code of ['exceeded_current_quota_error', 'insufficient_quota', 'InsufficientBalance', 'billing_hard_limit_reached', 'Arrearage', 'AccountOverdueError', 'QUOTA_EXCEEDED']) assert.equal(modelRetry({ failure: http(429, { codes: [code] }) }).retry, false, code);
  for (const code of ['rate_limit_exceeded', 'Throttling.RateQuota', 'Throttling.AllocationQuota', 'RPMQuotaExceeded', 'RESOURCE_EXHAUSTED', 'load_balancer_error']) assert.equal(modelRetry({ failure: http(429, { codes: [code] }) }).retry, true, code);
});

test('it waits as long as the service asked, unless that is too long or no time is left', () => {
  assert.equal(modelRetry({ failure: http(429, { retryAfterMs: 7000 }) }).delayMs, 7000);
  assert.equal(modelRetry({ failure: http(429, { retryAfterMs: 120000 }) }).reason, 'WAIT_TOO_LONG');
  assert.equal(modelRetry({ failure: http(503), remainingMs: 2000 }).reason, 'NO_TIME_LEFT');
});
