// Full output of a shell command whose result had to be shortened for the model
// (coding plan 2026-11-28, P0-2). The model sees the beginning and the end of the
// output; the whole text is kept here and read back with the `command_output` tool.
//
// The logs are Melo's own working files, not user data: one directory per
// conversation under `<home>/desktop/command-logs`, readable only by the user,
// each log at most 32 MB. The newest 40 per conversation are kept for 7 days; an
// older one is removed when a later command of the same conversation writes its
// log. A command whose output fits the model's window writes nothing.

import { mkdir, open, readdir, stat, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

export const COMMAND_LOG_MAX_BYTES = 32 * 1024 * 1024;
const KEEP_PER_CHAT = 40;
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const LOG_ID = /^[a-z0-9]{6,12}-[a-f0-9]{12}$/u;

export function commandLogDir(home, chatId) {
  const raw = String(chatId || '');
  const key = /^[\w-]{1,128}$/u.test(raw) ? raw : `chat-${createHash('sha256').update(raw || 'none').digest('hex').slice(0, 32)}`;
  return join(home, 'desktop', 'command-logs', key);
}

/**
 * A log that opens on the first `start` and appends in arrival order. Every write
 * is queued, so the file holds the output in the order it came; a failure to write
 * only means the log is not offered, never that the command fails.
 */
export function createCommandLog({ home, chatId }) {
  const id = `${Date.now().toString(36)}-${randomBytes(6).toString('hex')}`;
  const dir = commandLogDir(home, chatId);
  const path = join(dir, `${id}.log`);
  let handle = null, started = false, failed = false, capped = false, bytes = 0;
  let queue = Promise.resolve();
  const enqueue = work => { queue = queue.then(work).catch(() => { failed = true; }); };
  const append = text => {
    if (!started || failed || capped || !text) return;
    let buffer = Buffer.from(text, 'utf8');
    if (bytes + buffer.length > COMMAND_LOG_MAX_BYTES) { buffer = buffer.subarray(0, Math.max(0, COMMAND_LOG_MAX_BYTES - bytes)); capped = true; }
    bytes += buffer.length;
    if (buffer.length) enqueue(async () => { if (handle) await handle.write(buffer); });
  };
  return {
    id,
    get available() { return started && !failed; },
    get capped() { return capped; },
    /** Opens the log with everything received so far. */
    start(initial = '') {
      if (started) return;
      started = true;
      enqueue(async () => {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      });
      append(initial);
    },
    append,
    /** Flushes, closes and removes this conversation's expired logs. */
    async close() {
      if (!started) return;
      await queue;
      try { await handle?.close(); } catch { failed = true; }
      handle = null;
      await pruneCommandLogs(dir, path).catch(() => {});
    },
  };
}

async function pruneCommandLogs(dir, keepPath) {
  const now = Date.now();
  const entries = [];
  for (const name of await readdir(dir)) {
    if (!name.endsWith('.log')) continue;
    const file = join(dir, name);
    if (file === keepPath) continue;
    try { const info = await stat(file); if (info.isFile()) entries.push({ file, time: info.mtimeMs }); } catch { /* removed meanwhile */ }
  }
  entries.sort((a, b) => b.time - a.time);
  const expired = entries.filter((entry, index) => index >= KEEP_PER_CHAT - 1 || now - entry.time > KEEP_MS);
  for (const entry of expired) await unlink(entry.file).catch(() => {});
}

/** The whole log of one command in this conversation, or null when there is none. */
export async function readCommandLog({ home, chatId, id }) {
  if (!LOG_ID.test(String(id || ''))) return null;
  const file = join(commandLogDir(home, chatId), `${id}.log`);
  let handle;
  try { handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW); } catch { return null; }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > COMMAND_LOG_MAX_BYTES) return null;
    return (await handle.readFile()).toString('utf8');
  } finally { await handle.close().catch(() => {}); }
}
