/**
 * Private-chat allowlist wiring in the Telegram and Discord pollers. Like
 * pollingOffset.source.test.js these are structural guards: the pollers have
 * no injection seams, so a behavioural cycle test would need a mock harness
 * for the bot APIs, sendChatMessage and the state store. The rule itself is
 * tested in src/domain/agent/agentChannels.test.js.
 *
 * Locked here: (1) a private message from an unlisted sender is dropped before
 * the message is parsed (Telegram downloads attachments there), stored,
 * previewed in the channel status or sent to a model; (2) the reply gate never
 * answers a private chat without the allowlist.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const tgSource = readFileSync(join(here, 'telegramPolling.js'), 'utf8');
const dcSource = readFileSync(join(here, 'discordPolling.js'), 'utf8');

function before(source, first, second) {
  const a = source.indexOf(first);
  const b = source.indexOf(second);
  assert.ok(a > 0, `missing: ${first}`);
  assert.ok(b > 0, `missing: ${second}`);
  return a < b;
}

test('telegram: unlisted private senders are skipped before parsing, storing or replying', () => {
  const loop = tgSource.slice(tgSource.indexOf('for (const update of updates)'));
  assert.ok(before(loop, "rawMessage?.chat?.type === 'private' && !isPrivateSenderAllowed(telegramChannel, rawMessage?.from?.id)", 'await latestProcessableTelegramText('));
  assert.ok(before(loop, 'isPrivateSenderAllowed(telegramChannel', 'runtimeChannel.lastIncomingPreview'));
  assert.ok(before(loop, 'isPrivateSenderAllowed(telegramChannel', 'ensureTelegramChatRecord('));
  assert.match(tgSource, /if \(incoming\.chatType === 'private'\) \{\s*return isPrivateSenderAllowed\(telegramChannel, incoming\.senderId\);/);
});

test('discord: unlisted private senders are skipped before storing, previewing or replying', () => {
  const loop = dcSource.slice(dcSource.indexOf('await latestProcessableDiscordMessage(rawMessage'));
  assert.ok(before(loop, "incoming.chatType === 'private' && !isPrivateSenderAllowed(discordChannel, incoming.senderId)", 'runtimeChannel.lastIncomingPreview'));
  assert.ok(before(loop, 'isPrivateSenderAllowed(discordChannel', 'ensureDiscordChatRecord('));
  assert.match(dcSource, /if \(incoming\.chatType === 'private'\) \{\s*return isPrivateSenderAllowed\(discordChannel, incoming\.senderId\);/);
});
