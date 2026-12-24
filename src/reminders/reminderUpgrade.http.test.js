import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { journey } from '../testSupport/e2e/journey.js';
import { claimRun, newTask } from './taskRecord.js';

const entry = 'src/server.js';

test('a reminder saved by an earlier version arrives once, also when tasks share its file and Melo restarts', { timeout: 60_000 }, journey({ entry }, async ({ melo, model }) => {
  const chatId = await melo.openChat();
  const path = join(melo.home, 'reminders.json');
  const saved = async () => JSON.parse(await readFile(path, 'utf8'));
  // Exactly the fields an earlier version wrote.
  const due = { id: 'rem_due', text: 'Water the plants', fireAt: Date.now() - 1000, chatId, createdAt: '2026-01-01T00:00:00.000Z' };
  const later = { id: 'rem_later', text: 'Not yet', fireAt: Date.now() + 86400_000, chatId, createdAt: '2026-01-01T00:00:00.000Z' };
  const cutOff = newTask({ title: 'Digest', prompt: 'Write the digest' });
  claimRun(cutOff);
  await writeFile(path, JSON.stringify([due, later, cutOff]));
  await melo.restart();
  while ((await saved()).some(record => record.id === due.id)) await new Promise(done => setTimeout(done, 20));
  await melo.restart();
  await melo.openChat(chatId);
  const { activeChat, chats } = await melo.bootstrap();
  assert.deepEqual(activeChat.messages.map(message => message.content), ['提醒：Water the plants']);
  const [reminder, task] = await saved();
  assert.deepEqual(reminder, later, 'the one that is not due yet still waits, unchanged');
  assert.equal(task.status, 'waiting', 'a run that was cut off is not repeated');
  assert.equal(task.runs[0].outcome, 'interrupted');
  assert.equal(chats.some(chat => chat.id === task.chatId), false);
  assert.deepEqual(model.turns(), []);
}));
