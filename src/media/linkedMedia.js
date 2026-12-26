import { randomUUID } from 'node:crypto';
import { shownPicture } from '../images/shownPicture.js';
import { guardedFetch } from '../web/guardedFetch.js';
import { detectUrlKind } from './urlDetector.js';

const MAX_BYTES = 25 * 1024 * 1024;

async function download(url, { guard, signal }) {
  const response = await guardedFetch(url, { guard, signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_BYTES) throw new Error('The file is larger than 25 MB');
    chunks.push(chunk);
  }
  return { bytes: Buffer.concat(chunks), type: String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() };
}

/**
 * A link straight to a picture, a recording or a video: what is in it, read like an attachment of a message.
 * Null when the address is something else, or serves a page after all (hosts like to wrap a picture in one).
 */
export async function readLinkedMedia(url, { config, guard, signal, seesPictures = true }) {
  const kind = detectUrlKind(url);
  if (!['image', 'audio', 'video'].includes(kind)) return null;
  const { bytes, type } = await download(url, { guard, signal });
  if (/^text\/|html|json/.test(type)) return null;
  if (kind === 'image' && seesPictures) return { kind, bytes: bytes.length, text: '', picture: await shownPicture(bytes) };
  const { enrichMessageWithMediaContext } = await import('./index.js');
  const mimeType = type.startsWith(`${kind}/`) ? type : { image: 'image/png', audio: 'audio/mpeg', video: 'video/mp4' }[kind];
  const message = { attachments: [{ id: randomUUID(), kind, mimeType, url: `data:${mimeType};base64,${bytes.toString('base64')}` }] };
  await enrichMessageWithMediaContext(message, { config, modelSupportsVision: false });
  const [entry] = message.extractedMedia || [];
  const frames = (entry?.metadata?.keyframes || []).filter(frame => typeof frame === 'string' && frame.startsWith('data:image/'));
  return { kind, bytes: bytes.length, text: String(entry?.text || '').trim(), pictures: seesPictures ? await Promise.all(frames.slice(0, 4).map(shownPicture)) : [] };
}
