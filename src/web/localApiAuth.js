/**
 * Access token for the local HTTP API.
 *
 * The Host / Origin checks in originCheck.js stop browser pages, but any
 * program on the machine could still call /api directly, including the tool
 * approval endpoint. Every /api request now has to present this token.
 *
 * - The token lives in `<MELO_HOME>/desktop/local-api-token` (mode 0600) and
 *   survives restarts, so open windows and helper processes keep working.
 *   Delete the file and restart the server to rotate it.
 * - Programs send it as the `x-melo-token` header. A custom header cannot be
 *   set by an HTML form or a simple cross-site request.
 * - The browser UI cannot add headers to every fetch, <img> or EventSource,
 *   so it carries the token in an HttpOnly, SameSite=Strict cookie. The
 *   cookie is set by opening `/?melo_token=<token>` once; the server answers
 *   with a redirect that drops the token from the address.
 *
 * The token is never logged or returned in a response body.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, link, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const LOCAL_API_TOKEN_HEADER = 'x-melo-token';
export const LOCAL_API_TOKEN_QUERY = 'melo_token';
export const LOCAL_API_TOKEN_ENV = 'MELO_LOCAL_API_TOKEN';

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

// Paths that stay reachable without the token. /api/health only reports
// liveness and the runtime identity that launchers compare before they read
// the token; signed file URLs carry their own HMAC signature and expiry.
const PUBLIC_GET_PATHS = new Set(['/api/health']);
const PUBLIC_GET_PREFIXES = ['/api/files/signed'];

export function isLocalApiToken(value) {
  return typeof value === 'string' && TOKEN_PATTERN.test(value);
}

export async function readLocalApiToken(path) {
  try {
    const value = (await readFile(path, 'utf8')).trim();
    return isLocalApiToken(value) ? value : '';
  } catch {
    return '';
  }
}

/**
 * Returns the stored token, creating it on first use. Two servers starting on
 * the same home agree on one token: the file is published with link(), which
 * fails when another process got there first.
 */
export async function ensureLocalApiToken(path) {
  const existing = await readLocalApiToken(path);
  if (existing) {
    await chmod(path, 0o600).catch(() => {});
    return existing;
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(temporary, `${randomBytes(32).toString('base64url')}\n`, { mode: 0o600 });
  try {
    await chmod(temporary, 0o600);
    try {
      await link(temporary, path);
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      // A valid token from a concurrent start wins; an unreadable or malformed
      // file is replaced.
      if (!(await readLocalApiToken(path))) await rename(temporary, path);
    }
  } finally {
    await unlink(temporary).catch(() => {});
  }
  const token = await readLocalApiToken(path);
  if (!token) throw new Error('Local API token could not be created.');
  return token;
}

/** Cookie names are per port: cookies are shared by every port of one host. */
export function localApiTokenCookieName(port) {
  return `melo_token_${Number(port) || 0}`;
}

export function cookieValue(cookieHeader, name) {
  for (const part of String(cookieHeader || '').split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return '';
}

export function matchesLocalApiToken(supplied, token) {
  if (!isLocalApiToken(supplied) || !isLocalApiToken(token)) return false;
  return timingSafeEqual(Buffer.from(supplied), Buffer.from(token));
}

/** The header wins over the cookie; either must match exactly. */
export function isLocalApiRequestAuthorized(request, token, port) {
  const header = request?.headers?.[LOCAL_API_TOKEN_HEADER];
  if (typeof header === 'string' && header) return matchesLocalApiToken(header, token);
  return matchesLocalApiToken(cookieValue(request?.headers?.cookie, localApiTokenCookieName(port)), token);
}

export function isPublicApiRequest(method, pathname) {
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (PUBLIC_GET_PATHS.has(pathname)) return true;
  return PUBLIC_GET_PREFIXES.some(prefix => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

export function localApiTokenCookie(token, port) {
  return `${localApiTokenCookieName(port)}=${token}; Path=/; HttpOnly; SameSite=Strict`;
}

/**
 * Handles `GET <page>?melo_token=…`: always redirects to the same address
 * without the token, and sets the cookie only when the token matches.
 * Returns null when the request carries no token parameter.
 */
export function tokenBootstrapResponse(method, url, token, port) {
  if (method !== 'GET' || url.pathname.startsWith('/api/') || !url.searchParams.has(LOCAL_API_TOKEN_QUERY)) return null;
  const supplied = url.searchParams.get(LOCAL_API_TOKEN_QUERY) || '';
  const clean = new URL(url.href);
  clean.searchParams.delete(LOCAL_API_TOKEN_QUERY);
  const headers = { location: `${clean.pathname}${clean.search}${clean.hash}`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
  if (matchesLocalApiToken(supplied, token)) headers['set-cookie'] = localApiTokenCookie(token, port);
  return { status: 303, headers };
}

/** Address that opens the UI and sets the cookie, for launchers that hold the token. */
export function authenticatedPageUrl(origin, token) {
  const url = new URL('/', origin);
  url.searchParams.set(LOCAL_API_TOKEN_QUERY, token);
  return url.href;
}

/**
 * Whether this server enforces the token. Test servers (MELO_TEST_MODE=1)
 * skip it unless MELO_LOCAL_API_AUTH=required, so the existing route tests keep
 * exercising their own behaviour; the token gate has its own tests that turn it
 * on. Outside test mode it is always enforced.
 */
export function localApiAuthRequired(env = process.env) {
  if (env.MELO_TEST_MODE !== '1') return true;
  return env.MELO_LOCAL_API_AUTH === 'required';
}

/** Client side: the launcher's env value first, then the token file. */
export async function resolveClientLocalApiToken(path, env = process.env) {
  const fromEnv = String(env?.[LOCAL_API_TOKEN_ENV] || '').trim();
  if (isLocalApiToken(fromEnv)) return fromEnv;
  return path ? readLocalApiToken(path) : '';
}
