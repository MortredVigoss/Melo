import { createHash } from 'node:crypto';
import { normalizeChat } from './stateHydration.js';
import { saveThreadCheckpoint } from '../memory/checkpointer.js';
import {
  ensureChatThreadContext,
  buildThreadCheckpointPayload,
} from '../memory/chatThreadContext.js';

export { serializeChatForPersistence } from './chatManifest.js';

/**
 * @param {Array} chats
 * @param {{ threadsDir?: string }} [options] — explicit threadsDir to
 *   route every saveThreadCheckpoint + pruneThreadCheckpoints call
 *   through. CLAUDE.md §6: required when called from inside a captured
 *   load chain (e.g. readStateSnapshot's repair-save) so the disk
 *   target stays pinned to the home that started the chain. Omitted =
 *   legacy lazy resolution.
 */
export async function persistChatThreads(chats = [], { threadsDir, unchanged = new Set(), planMigration } = {}) {
  // Only legacy migrations need to declare the whole batch up front.
  // Regular indexed saves still stream one checkpoint at a time.
  const staged = [];
  const keepThreadIds = [];
  let written = 0;
  for (const chat of chats) {
    if (!chat?.id) continue;
    if (unchanged.has(chat.id)) {
      if (chat.checkpointId) keepThreadIds.push(chat.checkpointId);
      continue;
    }
    Object.assign(chat, normalizeChat(chat));
    if (!chat.messages.length) {
      chat.checkpointId = null;
      continue;
    }
    const payload = buildThreadCheckpointPayload(chat, ensureChatThreadContext(chat));
    const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    const checkpointId = `${chat.id}--${digest}`;
    if (chat.checkpointId !== checkpointId) {
      if (planMigration) staged.push({ chat, checkpointId, payload });
      else {
        await saveThreadCheckpoint(checkpointId, payload, { threadsDir });
        chat.checkpointId = checkpointId;
      }
      written += 1;
    }
    keepThreadIds.push(checkpointId);
  }
  if (staged.length) {
    await planMigration(staged.map(row => row.checkpointId));
    for (const { chat, checkpointId, payload } of staged) {
      await saveThreadCheckpoint(checkpointId, payload, { threadsDir });
      chat.checkpointId = checkpointId;
    }
  }
  // Cleanup is the caller's responsibility AFTER committing the manifest.
  return { keepThreadIds, written };
}
