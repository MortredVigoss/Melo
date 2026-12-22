import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  authenticatedPageUrl, cookieValue, ensureLocalApiToken, isLocalApiRequestAuthorized, isLocalApiToken,
  isPublicApiRequest, localApiAuthRequired, localApiTokenCookieName, matchesLocalApiToken,
  readLocalApiToken, resolveClientLocalApiToken, tokenBootstrapResponse,
} from './localApiAuth.js';

async function tempTokenPath(t) {
  const root = await mkdtemp(join(tmpdir(), 'melo-local-api-token-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, 'desktop', 'local-api-token');
}

test('token file is created once with owner-only permissions and reused', async t => {
  const path = await tempTokenPath(t);
  const first = await ensureLocalApiToken(path);
  assert.equal(isLocalApiToken(first), true);
  assert.equal(await ensureLocalApiToken(path), first);
  assert.equal(await readLocalApiToken(path), first);
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test('concurrent first starts agree on one token', async t => {
  const path = await tempTokenPath(t);
  const tokens = await Promise.all(Array.from({ length: 8 }, () => ensureLocalApiToken(path)));
  assert.equal(new Set(tokens).size, 1);
  assert.equal((await readFile(path, 'utf8')).trim(), tokens[0]);
});

test('a malformed token file is replaced', async t => {
  const path = await tempTokenPath(t);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, 'not a token\n');
  assert.equal(await readLocalApiToken(path), '');
  const token = await ensureLocalApiToken(path);
  assert.equal(isLocalApiToken(token), true);
});

test('requests authorize by header or by the per-port cookie only', () => {
  const token = 'a'.repeat(43);
  const other = 'b'.repeat(43);
  assert.equal(matchesLocalApiToken(token, token), true);
  assert.equal(matchesLocalApiToken(other, token), false);
  assert.equal(matchesLocalApiToken('', token), false);
  assert.equal(matchesLocalApiToken(token.slice(1), token), false);
  assert.equal(isLocalApiRequestAuthorized({ headers: {} }, token, 4000), false);
  assert.equal(isLocalApiRequestAuthorized({ headers: { 'x-melo-token': token } }, token, 4000), true);
  assert.equal(isLocalApiRequestAuthorized({ headers: { 'x-melo-token': other } }, token, 4000), false);
  // A wrong header is not rescued by a right cookie.
  assert.equal(isLocalApiRequestAuthorized({ headers: { 'x-melo-token': other, cookie: `melo_token_4000=${token}` } }, token, 4000), false);
  assert.equal(isLocalApiRequestAuthorized({ headers: { cookie: `x=1; melo_token_4000=${token}` } }, token, 4000), true);
  // Another port's cookie does not count.
  assert.equal(isLocalApiRequestAuthorized({ headers: { cookie: `melo_token_4001=${token}` } }, token, 4000), false);
  assert.equal(localApiTokenCookieName(4000), 'melo_token_4000');
  assert.equal(cookieValue('a=1; b = 2', 'b'), '2');
  assert.equal(cookieValue('', 'b'), '');
});

test('only liveness and signed file reads are public', () => {
  assert.equal(isPublicApiRequest('GET', '/api/health'), true);
  assert.equal(isPublicApiRequest('GET', '/api/files/signed/a.png'), true);
  assert.equal(isPublicApiRequest('GET', '/api/files/signed'), true);
  assert.equal(isPublicApiRequest('GET', '/api/files/signedx'), false);
  assert.equal(isPublicApiRequest('POST', '/api/health'), false);
  assert.equal(isPublicApiRequest('GET', '/api/bootstrap'), false);
  assert.equal(isPublicApiRequest('GET', '/api/tools/pending-permissions'), false);
});

test('page bootstrap sets the cookie only for the right token and always drops it from the address', () => {
  const token = 'c'.repeat(43);
  const good = tokenBootstrapResponse('GET', new URL(`http://127.0.0.1:4000/?view=chat&melo_token=${token}`), token, 4000);
  assert.equal(good.status, 303);
  assert.equal(good.headers.location, '/?view=chat');
  assert.equal(good.headers['set-cookie'], `melo_token_4000=${token}; Path=/; HttpOnly; SameSite=Strict`);
  const bad = tokenBootstrapResponse('GET', new URL('http://127.0.0.1:4000/?melo_token=wrong'), token, 4000);
  assert.equal(bad.status, 303);
  assert.equal(bad.headers.location, '/');
  assert.equal(bad.headers['set-cookie'], undefined);
  assert.equal(tokenBootstrapResponse('GET', new URL('http://127.0.0.1:4000/'), token, 4000), null);
  assert.equal(tokenBootstrapResponse('POST', new URL(`http://127.0.0.1:4000/?melo_token=${token}`), token, 4000), null);
  assert.equal(tokenBootstrapResponse('GET', new URL(`http://127.0.0.1:4000/api/bootstrap?melo_token=${token}`), token, 4000), null);
  assert.equal(authenticatedPageUrl('http://127.0.0.1:4000', token), `http://127.0.0.1:4000/?melo_token=${token}`);
});

test('the token is enforced outside test mode and opt-in inside it', () => {
  assert.equal(localApiAuthRequired({}), true);
  assert.equal(localApiAuthRequired({ MELO_LOCAL_API_AUTH: 'off' }), true);
  assert.equal(localApiAuthRequired({ MELO_TEST_MODE: '1' }), false);
  assert.equal(localApiAuthRequired({ MELO_TEST_MODE: '1', MELO_LOCAL_API_AUTH: 'required' }), true);
});

test('clients take the launcher value first, then the file', async t => {
  const path = await tempTokenPath(t);
  const stored = await ensureLocalApiToken(path);
  const passed = 'd'.repeat(43);
  assert.equal(await resolveClientLocalApiToken(path, { MELO_LOCAL_API_TOKEN: passed }), passed);
  assert.equal(await resolveClientLocalApiToken(path, { MELO_LOCAL_API_TOKEN: 'short' }), stored);
  assert.equal(await resolveClientLocalApiToken(path, {}), stored);
  assert.equal(await resolveClientLocalApiToken('', {}), '');
});
