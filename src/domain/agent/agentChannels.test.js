import test from 'node:test';
import assert from 'node:assert/strict';
import { isPrivateSenderAllowed, normalizeAgentChannel, normalizeAgentChannels, normalizeSenderIdList } from './agentChannels.js';

test('sender id lists keep only numeric ids, once each, in one canonical form', () => {
  assert.equal(normalizeSenderIdList('123, 456，789;123  abc @me -1 1.5'), '123, 456, 789');
  assert.equal(normalizeSenderIdList(['42', 42, ' 7 ']), '42, 7');
  assert.equal(normalizeSenderIdList(''), '');
  assert.equal(normalizeSenderIdList(undefined), '');
  assert.equal(normalizeSenderIdList('1'.repeat(25)), '');
});

test('a private message is allowed only from a listed sender; an empty list allows nobody', () => {
  const channel = normalizeAgentChannel('telegram', { allowedSenderIds: '111, 222' });
  assert.equal(channel.allowedSenderIds, '111, 222');
  assert.equal(isPrivateSenderAllowed(channel, '111'), true);
  assert.equal(isPrivateSenderAllowed(channel, 222), true);
  assert.equal(isPrivateSenderAllowed(channel, '333'), false);
  assert.equal(isPrivateSenderAllowed(channel, ''), false);
  assert.equal(isPrivateSenderAllowed(channel, undefined), false);
  assert.equal(isPrivateSenderAllowed(channel, '11'), false);
  assert.equal(isPrivateSenderAllowed(normalizeAgentChannel('telegram', {}), '111'), false);
  assert.equal(isPrivateSenderAllowed(null, '111'), false);
});

test('both channels carry the allowlist field', () => {
  const channels = normalizeAgentChannels({ discord: { allowedSenderIds: '900000000000000001' } });
  assert.equal(channels.telegram.allowedSenderIds, '');
  assert.equal(channels.discord.allowedSenderIds, '900000000000000001');
});
