// Real server with the local API token enforced (MELO_LOCAL_API_AUTH=required
// turns it on in test mode): /api needs the token by header or cookie, the
// approval endpoint included; health and the page shell stay reachable; the
// page bootstrap sets the cookie and strips the token from the address.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readDesktopDiagnostics } from './identity.js';
import { resolveRuntimePaths } from './paths.js';

test('local API requires the access token when enforced', { timeout: 45000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'melo-http-local-token-'));
  const child = spawn(process.execPath, ['src/server.js', '--host', '127.0.0.1', '--port', '0'], {
    cwd: fileURLToPath(new URL('../../', import.meta.url)),
    env: { ...process.env, MELO_HOME: root, MELO_TEST_MODE: '1', MELO_LOCAL_API_AUTH: 'required', MELO_MOCK_RESPONSE: 'isolated test',
      MELO_DREAMING_ENABLED: '0', MELO_MEMORY_RUNTIME: '0', MELO_DIAGNOSTICS_RECORD: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stderr.on('data', chunk => { logs += chunk; });
  const closed = once(child, 'exit');
  t.after(async () => {
    const force = setTimeout(() => child.kill('SIGKILL'), 6000);
    child.kill('SIGTERM');
    await closed;
    clearTimeout(force);
    await rm(root, { recursive: true, force: true });
  });
  const base = await new Promise((resolveBase, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Server did not start: ${logs.slice(-1500)}`)), 20000);
    child.once('exit', () => { clearTimeout(timeout); reject(new Error(`Server exited: ${logs.slice(-1500)}`)); });
    child.stdout.on('data', chunk => {
      logs += chunk;
      const match = logs.match(/listening at (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) { clearTimeout(timeout); resolveBase(match[1]); }
    });
  });
  const port = new URL(base).port;
  const tokenPath = join(root, 'desktop', 'local-api-token');
  const token = (await readFile(tokenPath, 'utf8')).trim();
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  if (process.platform !== 'win32') assert.equal((await stat(tokenPath)).mode & 0o777, 0o600);
  assert.equal(logs.includes(token), false, 'the token never appears in server output');

  // Without the token: reads, writes and the approval endpoint are refused.
  const bare = await fetch(`${base}/api/bootstrap`);
  assert.equal(bare.status, 401);
  assert.equal((await bare.json()).error, 'UNAUTHORIZED');
  const approval = await fetch(`${base}/api/tools/permission-response`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: 'made-up-request', granted: true, scope: 'once' }) });
  assert.equal(approval.status, 401);
  await approval.arrayBuffer();
  assert.equal((await fetch(`${base}/api/tools/pending-permissions`, { headers: { 'x-melo-token': 'x'.repeat(43) } })).status, 401);

  // Public: liveness and the page shell.
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
  const shell = await fetch(`${base}/`);
  assert.equal(shell.status, 200);
  await shell.arrayBuffer();

  // With the header.
  const withHeader = await fetch(`${base}/api/bootstrap`, { headers: { 'x-melo-token': token } });
  assert.equal(withHeader.status, 200);
  await withHeader.arrayBuffer();

  // Page bootstrap: a wrong token sets nothing; the right one sets the cookie.
  const wrong = await fetch(`${base}/?melo_token=${'y'.repeat(43)}`, { redirect: 'manual' });
  assert.equal(wrong.status, 303);
  assert.equal(wrong.headers.get('set-cookie'), null);
  const right = await fetch(`${base}/?melo_token=${token}`, { redirect: 'manual' });
  assert.equal(right.status, 303);
  assert.equal(right.headers.get('location'), '/');
  const cookie = right.headers.get('set-cookie');
  assert.match(cookie, new RegExp(`^melo_token_${port}=`));
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  const withCookie = await fetch(`${base}/api/bootstrap`, { headers: { cookie: cookie.split(';')[0] } });
  assert.equal(withCookie.status, 200);
  await withCookie.arrayBuffer();

  // The token does not replace the origin gate for writes.
  const foreign = await fetch(`${base}/api/settings`, { method: 'POST', headers: { 'x-melo-token': token, origin: 'https://untrusted.example', 'content-type': 'application/json' }, body: '{}' });
  assert.equal(foreign.status, 403);
  await foreign.arrayBuffer();

  // CLI diagnostics read the token file and still reach the server.
  const paths = resolveRuntimePaths({ env: { MELO_HOME: root }, testProcess: false });
  const health = await (await fetch(`${base}/api/health`)).json();
  const report = await readDesktopDiagnostics(paths, { status: 'running', runtime: health.runtime });
  assert.ok(report, 'diagnostics answered with the token from the file');
});
