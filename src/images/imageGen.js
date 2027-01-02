import { withImageOutput } from '../safety/imagePublication.js';
import { pendingImageReading, requireImageAccess } from '../runtime/providerDispatch.js';
import { beginUsage } from '../runtime/usageLedger.js';
/**
 * MiniMax image generation (T2I).
 *
 * Mirrors the shape of src/tts.js — same credentials (`minimaxApiKey`,
 * `minimaxGroupId`), same base host, same Bearer-token auth.
 *
 * API
 * ---
 *   POST https://api.minimaxi.chat/v1/image_generation
 *   headers: Authorization: Bearer <minimaxApiKey>
 *   body:
 *     {
 *       "model": "image-01",
 *       "prompt": "…",
 *       "aspect_ratio": "1:1" | "16:9" | "9:16" | "4:3" | "3:4" | "3:2" | "2:3",
 *       "n": 1
 *     }
 *
 * Response shape (observed):
 *   {
 *     "id": "...",
 *     "data": { "image_urls": ["https://...jpg"] },
 *     "base_resp": { "status_code": 0, "status_msg": "" }
 *   }
 *
 * Non-zero `status_code` indicates an application-level error even when the
 * HTTP status is 200.
 */


const MINIMAX_IMAGE_BASE = 'https://api.minimaxi.chat/v1/image_generation';
const MINIMAX_IMAGE_MODEL = 'image-01';
const GEN_TIMEOUT_MS = 90_000;

const VALID_ASPECT_RATIOS = new Set(['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3']);

const IMAGE_MIN_BYTES = 1024;
export { detectImageMimeFromBytes } from './imageValidation.js';
import { imageResultConflict, requireDecodedImage, unconfirmedImage, IMAGE_BYTE_LIMIT } from './imageValidation.js';

// This adapter requests a single result. Validate the full envelope before
// following a URL, even if another field appears to indicate success.
function singleImageUrl(receipt) {
  const urls = receipt?.data?.image_urls;
  const rows = [receipt, receipt?.data];
  if (receipt?.base_resp !== undefined) rows.push(receipt.base_resp);
  if (rows.some(row => imageResultConflict(row)) || !Array.isArray(urls) ||
      urls.length !== 1 || typeof urls[0] !== 'string' || !URL.canParse(urls[0])) {
    throw unconfirmedImage('MiniMax image generation: no image_urls or conflicting result.');
  }
  const url = new URL(urls[0]);
  if (url.protocol !== 'https:' || url.username || url.password) throw unconfirmedImage();
  return url.href;
}

async function downloadBytes(response, signal) {
  const chunks = [];
  let total = 0;
  if (!response.body) throw unconfirmedImage();
  for await (const chunk of response.body) {
    signal?.throwIfAborted();
    total += chunk.byteLength;
    if (total > IMAGE_BYTE_LIMIT) throw unconfirmedImage();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks,total);
}

/**
 * Generate an image via MiniMax.
 *
 * @param {object} opts
 * @param {string} opts.prompt         free-text description
 * @param {string} [opts.aspectRatio]  default "1:1"
 * @param {string} opts.apiKey
 * @param {string} [opts.groupId]      optional (TTS uses it as ?GroupId=…; unclear for image API — pass through for safety)
 * @param {AbortSignal} [opts.signal]  the caller's cancel
 * @param {number} [opts.timeoutMs]    test-only: limit of each of the two requests (default 90 s)
 * @returns {Promise<{ buffer: Buffer, mimeType: string, sourceUrl: string }>}
 */
export async function generateImageViaMinimax({ prompt, aspectRatio = '1:1', apiKey, groupId, signal, timeoutMs = GEN_TIMEOUT_MS }) {
  if (!prompt || typeof prompt !== 'string') {
    throw new Error('generateImageViaMinimax: prompt is required');
  }
  if (prompt.length > 1500) {
    throw Object.assign(
      new Error('MiniMax 图片要求最多 1500 字符，请缩短或拆分；未截断要求，也未发起生成。'),
      { code: 'IMAGE_PROMPT_TOO_LONG' },
    );
  }
  if (!apiKey) {
    throw new Error('generateImageViaMinimax: apiKey is required');
  }
  const ratio = VALID_ASPECT_RATIOS.has(aspectRatio) ? aspectRatio : '1:1';

  const url = groupId
    ? `${MINIMAX_IMAGE_BASE}?GroupId=${encodeURIComponent(groupId)}`
    : MINIMAX_IMAGE_BASE;

  // Each of the two requests ends at the time limit AND at the caller's
  // cancel. Until 2026-11-14 it was one or the other: a caller's signal
  // REPLACED the limit on the request (both product callers pass one, so the
  // 90 s never applied; an image turn then waited for whatever the HTTP
  // client gave up at), and the download had the limit but ignored the cancel.
  const limited = () => (signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs));

  for (let pending; (pending = pendingImageReading(signal));) await pending;
  requireImageAccess();
  const reservation=beginUsage({baseUrl:MINIMAX_IMAGE_BASE,apiKey,model:MINIMAX_IMAGE_MODEL,signal},{reserve:{images:1}});
  let generated=false;
  try {
  const res = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    signal: limited(),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: MINIMAX_IMAGE_MODEL,
      prompt,
      aspect_ratio: ratio,
      n: 1,
      response_format: 'url',
    }),
  });

  if (!res.ok) {
    throw new Error(`MiniMax image generation HTTP ${res.status}`);
  }
  const data = await res.json().catch(() => {
    signal?.throwIfAborted();
    throw unconfirmedImage();
  });
  const statusCode = data?.base_resp?.status_code;
  if (statusCode !== undefined && statusCode !== 0) {
    const msg = data?.base_resp?.status_msg || `status_code ${statusCode}`;
    throw new Error(`MiniMax image generation failed: ${msg}`);
  }
  const imageUrl = singleImageUrl(data);

  // Download the generated image. MiniMax URLs are usually pre-signed and
  // short-lived, so caching them on disk is the right move.
  signal?.throwIfAborted();
  for (let pending; (pending = pendingImageReading(signal));) await pending;
  requireImageAccess();
  const imgRes = await fetch(imageUrl, {
    redirect: 'error',
    signal: limited(),
  });
  if (!imgRes.ok) {
    throw new Error(`Failed to download generated image: HTTP ${imgRes.status}`);
  }
  const buffer = await downloadBytes(imgRes,signal);
  if (buffer.length < IMAGE_MIN_BYTES) throw unconfirmedImage('Generated image is too small.');
  const sniffedMime = await requireDecodedImage(buffer, signal);
  requireImageAccess();
  generated = true;
  return { buffer, mimeType: sniffedMime, sourceUrl: imageUrl };
  } finally { reservation?.settle(null,signal?.aborted ? 'cancelled' : generated ? 'completed' : 'failed',generated?{images:1}:{}); }
}

/**
 * Convenience: generate → save to disk. Returns absolute path.
 *
 * @param {object} opts          same as generateImageViaMinimax
 * @param {string} opts.outputPath  absolute destination path
 * @returns {Promise<{ path: string, bytes: number, mimeType: string }>}
 */
export async function generateAndSaveImage({ outputPath, ...rest }) {
  if (!outputPath) throw new Error('generateAndSaveImage: outputPath required');
  return withImageOutput(outputPath, rest, () => generateImageViaMinimax(rest));
}
