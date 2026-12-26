import { join } from 'node:path';
import { readFile, rm } from 'node:fs/promises';
import { atomicWriteJson } from '../../storage.js';
import { resumedWork } from '../../../shared/agent/askUser.js';

// What a turn had done before it asked the user something (shared/agent/askUser.js), one file per conversation:
//   <home>/desktop/pending-questions/<chatId>.json
// It is written before the question is saved and read by the next turn of that conversation, today or after a
// restart. The question itself is part of the message. A record whose message is gone (another branch, a
// restored backup) is not used. It stays on this computer: another device goes on from the words alone.
const fileOf = (home, chatId) => /^[A-Za-z0-9_-]{1,200}$/.test(String(chatId)) ? join(home, 'desktop', 'pending-questions', `${chatId}.json`) : null;

export async function savePendingWork(home, chatId, record) {
  const path = fileOf(home, chatId);
  if (path) await atomicWriteJson(path, record);
}

export async function clearPendingWork(home, chatId) {
  const path = fileOf(home, chatId);
  if (path) await rm(path, { force: true });
}

/** The saved work for the message the user sends now, or null. An unreadable file only costs the shortcut. */
export async function readPendingWork(home, chat) {
  const path = fileOf(home, chat.id);
  if (!path) return null;
  let record;
  try { record = JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') console.warn(`[question.work] ${error.message}`);
    return null;
  }
  return chat.messages.some(message => message.id === record?.messageId) ? resumedWork(record) : null;
}
