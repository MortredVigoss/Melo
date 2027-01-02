import { serverText } from '../shared/serverText.js';
import { conflictsWithCompletion } from '../tools/toolProtocol.js';

// Completion claims belong to provider records only. Never inspect the
// user's image description or embedded metadata for status flags.
export function imageResultConflict(record, progress = false) {
  return conflictsWithCompletion(record, progress) ||
    record.is_error === true || record.success === false || record.ok === false;
}

export const IMAGE_PIXEL_LIMIT = 80_000_000;
export const IMAGE_BYTE_LIMIT = 64 * 1024 * 1024;

/**
 * Sniff image format from buffer magic bytes.
 * Returns `image/png` | `image/jpeg` | `image/webp` | `image/gif` | null.
 */
export function detectImageMimeFromBytes(buffer) {
  if (!buffer || buffer.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) {
    return 'image/jpeg';
  }
  // WebP: "RIFF" ???? "WEBP"
  if (
    buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
    buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50
  ) {
    return 'image/webp';
  }
  // GIF: "GIF8"
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) {
    return 'image/gif';
  }
  return null;
}

const imageTrailers = new Map([
  ['image/png', Buffer.from('0000000049454e44ae426082','hex')],
  ['image/gif', Buffer.from([0x3b])],
  ['image/jpeg', Buffer.from([0xff,0xd9])],
]);

// A provider's completion flag and format header are not evidence of a
// readable artifact. Decode all pixels before creating a path or signing a
// URL. The decoder enforces the same pixel ceiling as our artifact writer.
export async function decodedImageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length > IMAGE_BYTE_LIMIT) return null;
  const type = detectImageMimeFromBytes(buffer);
  if (!type) return null;
  const trailer = imageTrailers.get(type);
  if (trailer && !buffer.subarray(-trailer.length).equals(trailer)) return null;
  if (type === 'image/webp' && buffer.length !== buffer.readUInt32LE(4) + 8) return null;
  try {
    const {default:sharp} = await import('sharp');
    const image = sharp(buffer, { animated: true, limitInputPixels: IMAGE_PIXEL_LIMIT, failOn: 'warning' });
    const metadata = await image.metadata();
    if ('image/'+metadata.format !== type) return null;
    await image.stats();
    return type;
  } catch {
    // Do not reflect a codec's diagnostic (which can contain input bytes).
    return null;
  }
}

// A completed generation may already be billable. Failure to validate it
// must never silently trigger another provider or publish any bytes.
export function unconfirmedImage(message = serverText('imageUnconfirmed',{},undefined,'zh')) {
  return Object.assign(new Error(message), {code:'IMAGE_OUTCOME_UNKNOWN'});
}

export async function requireDecodedImage(buffer, signal) {
  signal?.throwIfAborted();
  const type = await decodedImageMime(buffer);
  signal?.throwIfAborted();
  if (!type) throw unconfirmedImage('Generated image failed magic-byte check or full image decoding.');
  return type;
}
