// Attachment externalization (docs/tool-conversation-memory-design-20261017.md
// §2.3 "UI 长线程性能" item 2).
//
// User attachments used to live as inline `data:` URLs inside the message
// object, so every append rewrote a multi-MB thread file, cold start decoded
// all of that base64 into memory, the whole `activeChat` went to the UI and
// the sync layer carried it too. Large inline payloads are now written once
// to <home>/desktop/attachments/<id>.<ext> (0o600, dir 0o700) and the stored
// attachment keeps a small local URL (/api/media/attachments/<id>.<ext>),
// served by src/http/mediaRoutes.js. Tiny data URLs stay inline.
//
// The model request still needs bytes: `hydrateMessagesForModel` rebuilds
// data URLs for the few messages the message builder can actually send
// (the latest user turn plus the carry-forward reach), without touching the
// persisted chat.
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export const URL_PREFIX = '/api/media/attachments/';
// Data URLs at or below this size are kept inline: the file round trip would
// cost more than the bytes it saves.
export const INLINE_DATA_URL_LIMIT = 4 * 1024;
// Messages older than this (counted from the end of the thread) never reach
// the model with rich media: buildModelMessagesFromChat strips historical
// user turns and carries media forward at most 4 messages back.
const MODEL_HYDRATION_TAIL = 12;

const EXTENSIONS = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/pjpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
  'image/heic': 'heic', 'image/heif': 'heif', 'image/svg+xml': 'svg', 'image/bmp': 'bmp', 'image/tiff': 'tiff', 'image/avif': 'avif',
  'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/vnd.wave': 'wav', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3',
  'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac', 'audio/ogg': 'ogg', 'audio/webm': 'weba', 'audio/flac': 'flac', 'audio/x-flac': 'flac',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/x-m4v': 'm4v', 'video/webm': 'webm', 'video/x-matroska': 'mkv',
  'application/pdf': 'pdf', 'text/plain': 'txt', 'text/markdown': 'md', 'text/csv': 'csv', 'application/json': 'json',
  'application/octet-stream': 'bin',
};
const MIME_TYPES = {
  png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic', heif: 'image/heif', svg: 'image/svg+xml',
  bmp: 'image/bmp', tiff: 'image/tiff', avif: 'image/avif',
  wav: 'audio/wav', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', weba: 'audio/webm', flac: 'audio/flac',
  mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/x-m4v', webm: 'video/webm', mkv: 'video/x-matroska',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json', bin: 'application/octet-stream',
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Only names this module minted resolve: <uuid>.<ext>. Anything else — path
// separators, dots, encoded traversal — is rejected before touching the disk.
const NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{1,8}$/;
const DATA_URL = /^data:([^;,]*)(;[^,]*)?,(.*)$/s;

export const attachmentsDir = home => join(home, 'desktop', 'attachments');
export const attachmentUrl = name => URL_PREFIX + name;

export function isFileAttachmentUrl(url) {
  const value = String(url || '');
  return value.startsWith(URL_PREFIX) && NAME.test(value.slice(URL_PREFIX.length));
}

export function extensionForMime(mimeType = '') {
  const normalized = String(mimeType || '').trim().toLowerCase().split(';')[0];
  if (EXTENSIONS[normalized]) return EXTENSIONS[normalized];
  const generic = /^(?:image|audio|video)\/([a-z0-9]{1,8})$/.exec(normalized);
  return generic ? generic[1] : 'bin';
}

export function mimeTypeForName(name = '') {
  const extension = String(name || '').split('.').pop().toLowerCase();
  return MIME_TYPES[extension] || 'application/octet-stream';
}

// The file a local attachment URL points to, or null for anything else
// (remote URLs, data URLs, malformed or traversal-shaped names).
export function attachmentPath(url, home) {
  const value = String(url || '');
  if (!value.startsWith(URL_PREFIX)) return null;
  const name = value.slice(URL_PREFIX.length);
  return NAME.test(name) ? join(attachmentsDir(home), name) : null;
}

function parseDataUrl(url) {
  const match = DATA_URL.exec(String(url || ''));
  if (!match) return null;
  const parameters = String(match[2] || '').toLowerCase();
  if (!parameters.split(';').includes('base64')) return null;
  return { mimeType: String(match[1] || '').trim().toLowerCase() || 'application/octet-stream', payload: match[3] };
}

function shouldExternalize(attachment) {
  if (!attachment || typeof attachment !== 'object') return false;
  const url = String(attachment.url || '');
  return url.startsWith('data:') && url.length > INLINE_DATA_URL_LIMIT && Boolean(parseDataUrl(url));
}

// The URL remains usable by the display route. Automatic reuse additionally
// requires a receipt outside the served directory, created from the original
// upload. A digest echoed by an API client is not by itself a receipt.
const receiptDir = home => join(home, 'desktop', 'attachment-identities');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const identity = (name, id, size, digest) => sha256(JSON.stringify([name,id,size,digest]));
const verifiedSnapshots = new WeakSet();
const unavailable = () => Object.assign(new Error('无法确认原附件的内容，请重新附加文件后发送。'), {
  code:'ATTACHMENT_SNAPSHOT_UNVERIFIED', statusCode:409,
});
const imageLimit = 64 * 1024 * 1024;
const mediaLimit = 200 * 1024 * 1024;

// Do not use an unbounded readFile after a size check. Inspect and consume
// the same regular file descriptor, including when comparing a reused ID.
async function readBounded(path, limit, expected) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || !info.size || info.size > limit || (expected != null && expected !== info.size))
      throw unavailable();
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes,offset,bytes.length-offset,offset);
      if (!bytesRead) throw unavailable();
      offset += bytesRead;
    }
    if ((await file.stat()).size !== offset) throw unavailable();
    return bytes;
  } finally { await file.close(); }
}

async function fileExists(path) {
  try { await lstat(path); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

// Never grant an old unverified URL a new identity, even when a re-upload
// has exactly the same bytes. Both names are create-only. A failed publish
// falls back to inline data, and a stale receipt can never be repurposed.
async function storeSnapshot(home, proposed, bytes, id) {
  const dir = attachmentsDir(home);
  const receipts = receiptDir(home);
  await mkdir(dir,{recursive:true,mode:0o700});
  await mkdir(receipts,{recursive:true,mode:0o700});
  const digest = sha256(bytes);
  let name = proposed;
  if (await fileExists(join(dir,name)) || await fileExists(join(receipts,name))) {
    const receipt = await readBounded(join(receipts,name),64,64).catch(()=>null);
    if (receipt?.toString() === identity(name,id,bytes.length,digest)) {
      const original = await readBounded(join(dir,name),bytes.length,bytes.length).catch(()=>null);
      if (original?.equals(bytes)) return {name,digest};
    }
    name = randomUUID() + proposed.slice(proposed.lastIndexOf('.'));
  }
  const partial = join(dir,'.'+randomUUID()+'.part');
  try {
    await writeFile(partial,bytes,{flag:'wx',mode:0o600});
    await writeFile(join(receipts,name),identity(name,id,bytes.length,digest),{flag:'wx',mode:0o600});
    await link(partial,join(dir,name));
  } finally { await rm(partial,{force:true}).catch(()=>{}); }
  return {name,digest};
}

// Video keyframes (`extractedMedia[].metadata.keyframes[]`) are data URLs
// too and used to stay inline, so a video turn still bloated the thread
// file (audit L17). They are written like attachments and read back for
// the model window by hydrateMessagesForModel.
function keyframeNeedsExternalizing(url) {
  return typeof url === 'string' && url.startsWith('data:') && url.length > INLINE_DATA_URL_LIMIT && Boolean(parseDataUrl(url));
}

async function externalizeKeyframes(extractedMedia, home) {
  if (!Array.isArray(extractedMedia) || !extractedMedia.length) return extractedMedia;
  let changed = false;
  const next = [];
  for (const entry of extractedMedia) {
    const keyframes = entry?.metadata?.keyframes;
    if (!Array.isArray(keyframes) || !keyframes.some(keyframeNeedsExternalizing)) { next.push(entry); continue; }
    const stored = [];
    for (const url of keyframes) {
      if (!keyframeNeedsExternalizing(url)) { stored.push(url); continue; }
      const parsed = parseDataUrl(url);
      const bytes = Buffer.from(parsed.payload, 'base64');
      if (!bytes.length) { stored.push(url); continue; }
      const name = `${randomUUID()}.${extensionForMime(parsed.mimeType)}`;
      try {
        const snapshot = await storeSnapshot(home,name,bytes,null);
        stored.push(attachmentUrl(snapshot.name));
        changed = true;
      } catch {
        stored.push(url); // keep inline; the next turn tries again
      }
    }
    next.push({ ...entry, metadata: { ...entry.metadata, keyframes: stored } });
  }
  return changed ? next : extractedMedia;
}

function hasInlineKeyframes(message) {
  return Array.isArray(message?.extractedMedia) && message.extractedMedia.some(entry => Array.isArray(entry?.metadata?.keyframes) && entry.metadata.keyframes.some(keyframeNeedsExternalizing));
}

// Externalizes one attachment. Returns the file-backed attachment, or the
// input untouched when it is small, already file-backed, remote, or when the
// write fails (the inline bytes are then still the source of truth).
async function externalizeAttachment(attachment, home) {
  if (!shouldExternalize(attachment)) return attachment;
  const parsed = parseDataUrl(attachment.url);
  const bytes = Buffer.from(parsed.payload, 'base64');
  if (!bytes.length) return attachment;
  // A data URL can arrive without a type of its own: `data:;base64,` or the
  // generic `application/octet-stream`, which is what a browser writes for a
  // file it could not type (a PDF recognised by its name only). parseDataUrl
  // turns both into `application/octet-stream`; the type the attachment
  // declares is then the better fact. Until 2026-11-14 such a file was stored
  // as `<uuid>.bin` and lost its type.
  const declared = String(attachment.mimeType || '').trim().toLowerCase().split(';')[0];
  const mimeType = parsed.mimeType === 'application/octet-stream' && /^[a-z]+\/[a-z0-9.+-]+$/.test(declared)
    ? declared
    : parsed.mimeType;
  const extension = extensionForMime(mimeType);
  const id = attachment.id || randomUUID();
  const proposed = `${UUID.test(String(id)) ? String(id).toLowerCase() : randomUUID()}.${extension}`;
  let snapshot;
  try {
    snapshot = await storeSnapshot(home,proposed,bytes,id);
  } catch {
    return attachment;
  }
  return {
    ...attachment,
    id,
    url: attachmentUrl(snapshot.name),
    contentSha256: snapshot.digest,
    storage: 'file',
    mimeType,
    byteSize: bytes.length,
  };
}

export async function externalizeAttachments(attachments, { home } = {}) {
  if (!Array.isArray(attachments) || !attachments.length || !home) return Array.isArray(attachments) ? attachments : [];
  const result = [];
  let changed = false;
  for (const attachment of attachments) {
    const next = await externalizeAttachment(attachment, home);
    if (next !== attachment) changed = true;
    result.push(next);
  }
  return changed ? result : attachments;
}

// Media extractors copy the attachment URL into extractedMedia metadata
// (`metadata.url` / `metadata.originalUrl`); the UI matches previews by that
// value, so the copy follows the attachment to its file URL.
function rewriteExtractedMediaUrls(extractedMedia, replacements) {
  if (!Array.isArray(extractedMedia) || !replacements.size) return extractedMedia;
  let changed = false;
  const next = extractedMedia.map(entry => {
    const metadata = entry?.metadata;
    if (!metadata || typeof metadata !== 'object') return entry;
    let patched = null;
    for (const key of ['url', 'originalUrl']) {
      const replacement = replacements.get(metadata[key]);
      if (replacement) patched = { ...(patched || metadata), [key]: replacement };
    }
    if (!patched) return entry;
    changed = true;
    return { ...entry, metadata: patched };
  });
  return changed ? next : extractedMedia;
}

// Externalizes a whole message. Returns `message` by identity when nothing
// changed, otherwise a shallow clone with the new attachments (and patched
// extractedMedia metadata).
export async function externalizeMessageAttachments(message, { home } = {}) {
  const attachments = Array.isArray(message?.attachments) ? message.attachments : [];
  const next = await externalizeAttachments(attachments, { home });
  const replacements = new Map();
  attachments.forEach((attachment, index) => {
    if (next[index] !== attachment) replacements.set(attachment.url, next[index].url);
  });
  let extractedMedia = next === attachments ? message?.extractedMedia : rewriteExtractedMediaUrls(message.extractedMedia, replacements);
  if (home) extractedMedia = await externalizeKeyframes(extractedMedia, home);
  if (next === attachments && extractedMedia === message?.extractedMedia) return message;
  return { ...message, attachments: next, extractedMedia };
}

// Cache an immutable, verified snapshot. Recheck every reference against
// its original binding, even if another message already read that path.
async function restoreSnapshot(attachment, home, cache, keyframe) {
  const path = attachmentPath(attachment?.url,home);
  if (!path) return attachment;
  const name = attachment.url.slice(URL_PREFIX.length);
  const id = keyframe ? null : attachment.id;
  const mime = mimeTypeForName(name);
  const image = keyframe || attachment.kind==='image' || mime.startsWith('image/') ||
    /^image\//i.test(attachment.mimeType || '');
  let snapshot = cache.get(path);
  if (!verifiedSnapshots.has(snapshot)) {
    // Preserve the old display-only placeholder for a missing legacy file.
    if (!attachment.contentSha256 && !keyframe && !await fileExists(path)) return attachment;
    try {
      const receipt = await readBounded(join(receiptDir(home),name),64,64);
      const expected = receipt.toString();
      if (!keyframe && (!id || !Number.isSafeInteger(attachment.byteSize) ||
          expected !== identity(name,id,attachment.byteSize,attachment.contentSha256))) throw unavailable();
      const bytes = await readBounded(path,image ? imageLimit : mediaLimit,attachment.byteSize);
      const digest = sha256(bytes);
      if (expected !== identity(name,id,bytes.length,digest)) throw unavailable();
      snapshot = Object.freeze({expected,digest,size:bytes.length,payload:bytes.toString('base64')});
      verifiedSnapshots.add(snapshot);
      cache.set(path,snapshot);
    } catch { throw unavailable(); }
  }
  if (snapshot.expected !== identity(name,id,snapshot.size,snapshot.digest) ||
      (!keyframe && (!id || snapshot.digest !== attachment.contentSha256 || attachment.byteSize !== snapshot.size)) ||
      (image && snapshot.size > imageLimit)) throw unavailable();
  const type = typeof attachment.mimeType === 'string' && /^[a-z]+\/[a-z0-9.+-]+$/i.test(attachment.mimeType)
    ? attachment.mimeType.toLowerCase() : mime;
  return { ...attachment, url:`data:${type};base64,${snapshot.payload}` };
}

export async function hydrateAttachments(attachments, { home, cache = new Map() } = {}) {
  if (!Array.isArray(attachments) || !attachments.length || !home) return Array.isArray(attachments) ? attachments : [];
  const result = [];
  let changed = false;
  for (const attachment of attachments) {
    const next = await restoreSnapshot(attachment,home,cache,false);
    if (next !== attachment) changed = true;
    result.push(next);
  }
  return changed ? result : attachments;
}

// Model-facing view of a message window: shallow clones of the messages whose
// file-backed attachments were rehydrated; every other message is returned by
// identity. Only the last `tail` messages are considered (see
// MODEL_HYDRATION_TAIL). The persisted chat is never mutated.
export async function hydrateMessagesForModel(messages, { home, tail = MODEL_HYDRATION_TAIL } = {}) {
  if (!Array.isArray(messages) || !messages.length || !home) return Array.isArray(messages) ? messages : [];
  const cache = new Map();
  const start = Math.max(0, messages.length - tail);
  const current = messages.findLastIndex(message => message?.role === 'user');
  let changed = false;
  const result = messages.slice();
  for (let index = start; index < messages.length; index += 1) {
    const message = messages[index];
    const attachments = message?.attachments;
    let next = message;
    try {
      if (Array.isArray(attachments) && attachments.some(attachment => isFileAttachmentUrl(attachment?.url))) {
        const hydrated = await hydrateAttachments(attachments, { home, cache });
        if (index === current && hydrated.some(item => isFileAttachmentUrl(item?.url))) throw unavailable();
        if (hydrated !== attachments) next = { ...next, attachments: hydrated };
      }
      const extractedMedia = await hydrateKeyframes(message?.extractedMedia, { home, cache });
      if (extractedMedia !== message?.extractedMedia) next = { ...next, extractedMedia };
    } catch (error) {
      // Selected inputs have already been projected onto the current turn.
      // Unused legacy media can stay local without breaking unrelated chat.
      if (error.code !== 'ATTACHMENT_SNAPSHOT_UNVERIFIED' || index === current || current < 0) throw error;
      continue;
    }
    if (next === message) continue;
    changed = true;
    result[index] = next;
  }
  return changed ? result : messages;
}

// File-backed keyframes back to data URLs (the message builder only emits
// `data:image/` keyframes to the model).
async function hydrateKeyframes(extractedMedia, { home, cache }) {
  if (!Array.isArray(extractedMedia) || !extractedMedia.some(entry => Array.isArray(entry?.metadata?.keyframes) && entry.metadata.keyframes.some(isFileAttachmentUrl))) return extractedMedia;
  const next = [];
  let changed = false;
  for (const entry of extractedMedia) {
    const keyframes = entry?.metadata?.keyframes;
    if (!Array.isArray(keyframes) || !keyframes.some(isFileAttachmentUrl)) { next.push(entry); continue; }
    const urls = [];
    for (const url of keyframes) urls.push((await restoreSnapshot({url},home,cache,true)).url);
    if (urls.every((url, index) => url === keyframes[index])) { next.push(entry); continue; }
    changed = true;
    next.push({ ...entry, metadata: { ...entry.metadata, keyframes: urls } });
  }
  return changed ? next : extractedMedia;
}

// Lazy migration for threads written before externalization. Mutates `chat`
// in place (so the current turn already sees the file URLs) and returns the
// patches to replay onto the freshly loaded chat inside the state write queue
// (`applyAttachmentMigration`). Each file is written before its URL is
// replaced; a failed write keeps the inline data URL and leaves the chat
// unmarked so the next turn tries again.
export async function migrateInlineAttachments(chat, { home } = {}) {
  const migration = { chatId: chat?.id || null, patches: [], migrated: 0, failed: 0, complete: false };
  if (!chat || typeof chat !== 'object' || !home) return migration;
  if (chat.attachmentsExternalized === true) { migration.complete = true; return migration; }
  const messages = Array.isArray(chat.messages) ? chat.messages : [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    const attachments = Array.isArray(message?.attachments) ? message.attachments : [];
    if (!attachments.some(shouldExternalize) && !hasInlineKeyframes(message)) continue;
    const next = await externalizeMessageAttachments(message, { home });
    const remaining = next.attachments.filter(shouldExternalize).length + (hasInlineKeyframes(next) ? 1 : 0);
    migration.failed += remaining;
    migration.migrated += attachments.filter(shouldExternalize).length + (hasInlineKeyframes(message) ? 1 : 0) - remaining;
    if (next === message) continue;
    // Patch in place so references held by the caller (the message just
    // pushed for this turn) keep pointing at the same object.
    message.attachments = next.attachments;
    message.extractedMedia = next.extractedMedia;
    migration.patches.push({ messageId: message.id, attachments: next.attachments, extractedMedia: next.extractedMedia });
  }
  migration.complete = migration.failed === 0;
  if (migration.complete) chat.attachmentsExternalized = true;
  return migration;
}

// Replays a migration onto another copy of the same chat (the one loaded
// inside updateStateAtomically). Messages are matched by id; a message that
// disappeared in the meantime is simply skipped.
export function applyAttachmentMigration(chat, migration) {
  if (!chat || !migration || migration.chatId !== chat.id) return chat;
  const byId = new Map(migration.patches.map(patch => [patch.messageId, patch]));
  if (byId.size && Array.isArray(chat.messages)) {
    chat.messages = chat.messages.map(message => {
      const patch = byId.get(message?.id);
      return patch ? { ...message, attachments: patch.attachments, extractedMedia: patch.extractedMedia } : message;
    });
  }
  if (migration.complete) chat.attachmentsExternalized = true;
  return chat;
}
