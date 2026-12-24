// Address ranges the user writes in the settings, as CIDR text.
import { isIP } from 'node:net';

/**
 * Proxy software in fake-IP mode answers every DNS question with an address
 * from a range of its own. These ranges say which ones, as CIDR text.
 */
export const DEFAULT_PROXY_ADDRESS_RANGES = Object.freeze(['198.18.0.0/15']);
const MIN_PREFIX = 8; // A shorter prefix would switch the check off for a large part of the internet.
export function parseAddressRange(value) {
  const match = /^([0-9a-f:.]+)\/(\d{1,3})$/i.exec(String(value ?? '').trim());
  const family = match ? isIP(match[1]) : 0;
  const prefix = Number(match?.[2]);
  if (!family || prefix < MIN_PREFIX || prefix > (family === 4 ? 32 : 128)) return null;
  return { address: match[1].toLowerCase(), prefix, family, text: `${match[1].toLowerCase()}/${prefix}` };
}
export function normalizeAddressRanges(value) {
  if (!Array.isArray(value)) return [...DEFAULT_PROXY_ADDRESS_RANGES];
  return [...new Set(value.map(row => parseAddressRange(row)?.text).filter(Boolean))].slice(0, 32);
}
