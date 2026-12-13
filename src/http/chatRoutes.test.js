import test from 'node:test';
import assert from 'node:assert/strict';
import { chatResponse } from './chatRoutes.js';
import { chatReceipt } from '../services/chat/sendChatMessage.js';

test('business results remain independent of a saved message and a completed HTTP stream', () => {
  for (const [status, outcome] of [
    [undefined, 'failed'], ['needs_user','needs_user'], ['completed', 'completed'], ['partial', 'partial'], ['unverified', 'partial'],
    ['budget_exhausted', 'failed'], ['cancelled', 'cancelled'], ['interrupted', 'interrupted'],
  ]) {
    const message = { id: 'm', metadata: { completion: { outcome: status } } };
    assert.deepEqual(chatReceipt(message), { assistantMessage: message, messageSaved: true, bootstrap: null, outcome });
  }
  assert.equal(chatReceipt({ metadata: { executionError: 'RATE_LIMIT', completion: { outcome: 'completed' } } }).outcome, 'failed');
});

test('a bootstrap failure after commit preserves the receipt and replay identity', async () => {
  const receipt = { ...chatReceipt({ id: 'reply', metadata: {} }), requestId: 'r', runId: 'turn', replayed: true };
  let reads = 0;
  const fail = async () => { reads++; throw new Error('synthetic page read error'); };
  assert.equal(await chatResponse(receipt, { skipBootstrap: true }, fail), receipt);
  assert.equal(reads, 0);
  const response = await chatResponse(receipt, {}, fail);
  assert.deepEqual(response, { ...receipt, bootstrapError: { code: 'BOOTSTRAP_UNAVAILABLE' } });
  assert.equal(reads, 1);
});
