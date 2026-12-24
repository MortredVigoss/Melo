// fetch() for pages whose address or redirects Melo did not choose. Every hop
// is checked by the network guard, and the connection goes to the addresses
// that were checked, so a name cannot change its answer in between.
import http from 'node:http';
import https from 'node:https';
import { Readable, pipeline } from 'node:stream';
import { createBrotliDecompress, createGunzip } from 'node:zlib';
import { checkedLookup, createNetworkGuard } from './networkGuard.js';

const MAX_REDIRECTS = 20;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const NO_BODY = new Set([204, 205, 304]);

/** A name lookup cannot be cancelled, but a stopped task does not wait for it. */
function untilStopped(work, signal) {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

async function open(url, { guard, headers, signal }) {
  const { addresses } = await untilStopped(guard.check(url.href), signal);
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).request(url, {
      agent: false, signal, lookup: checkedLookup(addresses), headers: Object.fromEntries(headers),
    }, resolve);
    request.on('error', error => reject(signal?.aborted ? signal.reason : error));
    request.end();
  });
}

function toResponse(incoming, url) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) for (const item of [value].flat()) headers.append(name, item);
  let body = null;
  if (NO_BODY.has(incoming.statusCode)) incoming.resume();
  else {
    const encoding = String(incoming.headers['content-encoding'] || '').trim().toLowerCase();
    const decoder = /^(?:x-)?gzip$/.test(encoding) ? createGunzip() : encoding === 'br' ? createBrotliDecompress() : null;
    if (decoder) { pipeline(incoming, decoder, () => {}); headers.delete('content-encoding'); headers.delete('content-length'); }
    body = Readable.toWeb(decoder || incoming);
  }
  const response = new Response(body, { status: incoming.statusCode, statusText: incoming.statusMessage, headers });
  Object.defineProperty(response, 'url', { value: url.href });
  return response;
}

export async function guardedFetch(target, { guard = createNetworkGuard(), headers = {}, signal } = {}) {
  const sent = new Headers({ accept: '*/*', ...headers });
  sent.set('accept-encoding', 'gzip, br');
  let url = new URL(target);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    signal?.throwIfAborted();
    const incoming = await open(url, { guard, headers: sent, signal });
    const { location } = incoming.headers;
    if (!location || !REDIRECTS.has(incoming.statusCode)) return toResponse(incoming, url);
    incoming.on('error', () => {});
    incoming.destroy();
    const next = new URL(location, url);
    // A sign-in for one site is never carried to another.
    if (next.origin !== url.origin) { sent.delete('cookie'); sent.delete('authorization'); }
    url = next;
  }
  throw new Error(`Too many redirects: ${target}`);
}
