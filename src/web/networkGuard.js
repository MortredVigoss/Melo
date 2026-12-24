// The one address check for everything Melo reads from the web: page fetches,
// browser pages, screenshots and the browsers of external readers.
//
// A page chooses where it redirects to and what its name resolves to, so the
// name in the URL proves nothing. The guard resolves the name, classifies every
// address behind it and is asked again for each hop. Callers that open the
// connection themselves (guardedFetch.js, filterProxy.js) connect to exactly
// the addresses that were checked.
import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { loadConfig } from '../config.js';
import { currentRequestContext } from '../runtime/requestScope.js';
import { getServerOrigin, verifySignedFileUrl } from './urlSigning.js';
import { classifyAddress, isLoopbackAddress, isMetadataHostname, isPrivateHostname } from '../tools/urlSafety.js';
import { normalizeAddressRanges, parseAddressRange } from '../shared/addressRanges.js';

// A page asks for the same hosts many times. Only the browser guard reuses an
// answer; the browser resolves the name itself anyway.
const REUSE_MS = 10_000;
const PREFLIGHT_MS = 3_000;

let lookupOverride = null;
export function _setLookupForTests(fn) { lookupOverride = fn || null; }

export class NetworkAddressError extends Error {
  constructor(code, target, addresses = []) {
    const where = `${target.host}:${target.port}`;
    const at = addresses.length && addresses[0] !== target.host ? ` (${addresses.join(', ')})` : '';
    super(code === 'FORBIDDEN_ADDRESS'
      ? `${where}${at} is a link-local or cloud metadata address, which is never opened.`
      : `${where}${at} is on this machine or the local network.`);
    this.name = 'NetworkAddressError';
    this.code = code;
    Object.assign(this, target, { addresses, rules: addresses.map(address => `${where}>${address}`) });
  }
}
export const isAddressError = error => error instanceof NetworkAddressError;

function blockListOf(ranges) {
  const list = new BlockList();
  for (const range of normalizeAddressRanges(ranges).map(parseAddressRange)) list.addSubnet(range.address, range.prefix, range.family === 4 ? 'ipv4' : 'ipv6');
  return list;
}

/** A file link Melo signed itself for this session; no page can make one. */
function isOwnFile(value) {
  const url = new URL(value);
  return url.origin === getServerOrigin() && url.pathname.startsWith('/api/files/signed/') && verifySignedFileUrl(url.searchParams) !== null;
}

function targetOf(value) {
  const url = new URL(value);
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) throw Object.assign(new Error(`Only http and https addresses can be opened, not ${url.protocol}`), { code: 'UNSUPPORTED_SCHEME' });
  return { url: url.href, host: url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase(), port: Number(url.port) || (/^(?:https|wss):$/.test(url.protocol) ? 443 : 80) };
}

/**
 * `config`     settings with proxyAddressRanges; the request's or the saved ones by default
 * `isApproved` whether the user already allowed a rule (`host:port>address`)
 * `allow`      URLs Melo serves itself, such as a document it is about to print
 */
export function createNetworkGuard({ config, isApproved = () => false, allow = [] } = {}) {
  const approved = new Set();
  const own = new Set(allow.map(value => { const { host, port } = targetOf(value); return `${host}:${port}`; }));
  const recent = new Map();
  let ranges;
  const proxyRanges = () => ranges ||= (async () => blockListOf((config || currentRequestContext()?.config || await loadConfig().catch(() => ({}))).proxyAddressRanges))();

  async function inspect(value) {
    const target = targetOf(value);
    const { host } = target;
    if (isMetadataHostname(host)) throw new NetworkAddressError('FORBIDDEN_ADDRESS', target);
    const literal = isIP(host);
    const addresses = literal ? [{ address: host, family: literal }] : await (lookupOverride || dnsLookup)(host, { all: true, verbatim: true });
    if (!addresses.length) throw Object.assign(new Error(`${host} has no address.`), { code: 'ENOTFOUND' });
    const list = await proxyRanges();
    // A range covers names only: nobody types an address the proxy made up.
    const standIn = row => !literal && !isLoopbackAddress(row.address) && list.check(row.address, row.family === 6 ? 'ipv6' : 'ipv4');
    const kinds = addresses.map(row => standIn(row) ? 'public' : classifyAddress(row.address));
    const pick = kind => addresses.filter((_, index) => kinds[index] === kind).map(row => row.address);
    if (kinds.includes('forbidden')) throw new NetworkAddressError('FORBIDDEN_ADDRESS', target, pick('forbidden'));
    // An intranet name stays local even when a proxy answers for it.
    const local = isPrivateHostname(host) ? addresses.map(row => row.address) : pick('local');
    return { ...target, addresses, local };
  }

  const guard = {
    /** Resolves to `{ url, host, port, addresses, local }`; throws a NetworkAddressError for an address that may not be opened. */
    async check(value, { reuse = false } = {}) {
      const { protocol, host: origin } = new URL(value);
      const key = `${protocol}//${origin}`;
      let entry = reuse ? recent.get(key) : null;
      if (!entry || Date.now() - entry.at > REUSE_MS) {
        entry = { at: Date.now(), work: inspect(value) };
        if (reuse) { recent.set(key, entry); entry.work.catch(() => recent.delete(key)); }
      }
      const { local, ...target } = { ...await entry.work, url: new URL(value).href };
      if (local.length && !own.has(`${target.host}:${target.port}`) && !isOwnFile(value)) {
        const error = new NetworkAddressError('LOCAL_ADDRESS', target, local);
        if (!error.rules.every(rule => approved.has(rule) || isApproved(rule))) throw error;
      }
      return { ...target, local: local.length > 0 };
    },
    /** Asks before any work starts. A name that does not resolve is left to the reader, which reports it properly. */
    async preflight(value) {
      let timer;
      const late = new Promise(resolve => { timer = setTimeout(() => resolve({ local: false }), PREFLIGHT_MS); });
      const checked = guard.check(value).catch(error => { if (isAddressError(error)) throw error; return { local: false }; });
      try { return await Promise.race([checked, late]); } finally { clearTimeout(timer); checked.catch(() => {}); }
    },
    approve(error) { for (const rule of error.rules) approved.add(rule); },
  };
  return guard;
}

/** `lookup` option for net / http that only hands out addresses that were checked. */
export const checkedLookup = addresses => (_host, options, callback) =>
  options?.all ? callback(null, addresses) : callback(null, addresses[0].address, addresses[0].family);
