import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { journey } from '../testSupport/e2e/journey.js';
import { until } from '../testSupport/e2e/runWindow.js';

const entry = 'src/server.js';
// What desktop-app/RunMonitor.swift decodes. One notice it cannot decode would lose the whole answer.
const decodable = row => Number.isSafeInteger(row.id) && [row.runId, row.chatId, row.notification].every(value => typeof value === 'string' && value);

test('a reminder that comes due wakes a waiting reader once, also over a restart, and stays unread until it is seen', { timeout: 60_000 }, journey({ entry }, async ({ melo }) => {
  const chatId = await melo.openChat();
  const path = join(melo.home, 'reminders.json');
  const record = (id, delay) => ({ id, text: `Text of ${id}`, fireAt: Date.now() + delay, chatId, createdAt: '2026-01-01T00:00:00.000Z' });
  const delivered = () => until('delivered', async () => JSON.parse(await readFile(path, 'utf8')).length === 0);
  const missed = record('rem_missed', -60_000), next = record('rem_next', 6000);
  await writeFile(path, JSON.stringify([missed, next]));
  await melo.restart();

  // Missed while Melo was closed: it is delivered before anybody can ask.
  await until('the missed reminder', async () => (await melo.get('/api/runs')).unread.length);
  const first = await melo.get('/api/runs');
  assert.deepEqual(first.notices.map(row => [row.kind, row.runId, row.chatId, row.title]), [['reminder', 'reminder_rem_missed', chatId, missed.text]]);
  assert.ok(first.notices.every(decodable));
  assert.doesNotMatch(first.notices[0].notification, /rem_missed/, 'the lock screen shows no words of the user');
  assert.deepEqual(first.runs, []);

  // The next one ends the wait of the shell, and is told once.
  const woken = await melo.get(`/api/runs?wait=1&after=${first.revision}&notice=${first.notice}`);
  assert.deepEqual(woken.notices.map(row => row.runId), ['reminder_rem_next']);
  assert.deepEqual((await melo.get(`/api/runs?notice=${woken.notice}`)).notices, []);
  assert.deepEqual(woken.unread.map(row => [row.chatId, row.notice, row.kind, row.title]), [[chatId, woken.notice, 'reminder', next.text]]);

  // An older look does not take the newer one off the list.
  assert.deepEqual(await melo.post('/api/runs/seen', { chatId, notice: first.notice }), { seen: false });
  assert.deepEqual(await melo.post('/api/runs/seen', { chatId, notice: woken.notice }), { seen: true });
  const read = await melo.get('/api/runs');
  assert.deepEqual([read.unread, read.notices], [[], []]);

  // Melo was cut off after the message was saved and before the record was removed.
  await delivered();
  await melo.stop();
  await writeFile(path, JSON.stringify([missed]));
  await melo.restart();
  await delivered();
  const again = await melo.get('/api/runs?notice=1');
  assert.deepEqual([again.notices, again.unread], [[], []]);
  await melo.openChat(chatId);
  assert.equal((await melo.bootstrap()).activeChat.messages.length, 2);
}));
