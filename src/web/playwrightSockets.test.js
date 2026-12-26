// The browser CLI's daemon socket.
//
// Found 2026-11-14 by running the CLI: on macOS a browser session could be
// opened once per Melo process. The CLI builds its socket path as
//   <tmpdir>/pw-<8 hex>/cli/<16 hex>-<session name>.sock
// and macOS's temp directory is 49 characters, so with Melo's session names
// the path passed the 103 bytes a unix socket path may have. The kernel cut
// the name short when the daemon bound it, the daemon could not find its own
// socket to remove on close, and every later `open` of that session failed
// with EADDRINUSE. After the first idle close, page reading and search had
// lost their browser for good, without any error the user could see.
//
// The fix points the CLI at a short directory only this user can enter.
// The first group of tests is about that directory; the last one opens,
// closes and reopens a real browser session.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import {
  cleanupStalePlaywrightDaemons,
  createPlaywrightSession,
  defaultSocketPathLength,
  ensurePrivateSocketsDir,
} from './playwrightFetcher.js';
import { playwrightCliMissing } from '../testSupport/playwrightCli.js';

const posix = process.platform !== 'win32';
const scratch = mkdtempSync(join(tmpdir(), 'melo-pw-sockets-test-'));
after(() => { try { rmSync(scratch, { recursive: true, force: true }); } catch {} });

test('the default socket path of a Melo session does not fit under the macOS temp directory, and fits under /tmp', () => {
  const name = 'melo-search-p99207-0a1b2c41';
  // The shape of every macOS per-user temp directory.
  const macTemp = '/var/folders/7v/7w70lvfd6dl3s4y5__3k2ngw0000gn/T';
  assert.equal(defaultSocketPathLength(name, macTemp), `${macTemp}/pw-00000000/cli/0000000000000000-${name}.sock`.length);
  assert.ok(defaultSocketPathLength(name, macTemp) > 103, 'longer than a macOS socket path may be');
  assert.ok(defaultSocketPathLength(name, '/tmp') <= 103);
  assert.equal(defaultSocketPathLength(name, '/tmp/東京') - defaultSocketPathLength(name, '/tmp/xx'), 4, 'count UTF-8 bytes');
  // The directory Melo uses instead keeps the path whole, also for the longest pid and uid.
  assert.ok('/tmp/melo-pw-4294967295/cli/0000000000000000-melo-search-p4194304-0a1b2c41.sock'.length <= 103);
});

test('ensurePrivateSocketsDir creates a directory closed to everyone else and accepts it again', { skip: !posix }, () => {
  const dir = join(scratch, 'fresh');
  assert.equal(ensurePrivateSocketsDir(dir), dir);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(ensurePrivateSocketsDir(dir), dir, 'an existing private directory of ours is used as is');
});

test('ensurePrivateSocketsDir refuses anything that is not a private directory of this user', { skip: !posix }, () => {
  const open = join(scratch, 'open-to-others');
  mkdirSync(open, { mode: 0o700 });
  chmodSync(open, 0o755);
  assert.equal(ensurePrivateSocketsDir(open), null, 'readable by others');

  const target = join(scratch, 'link-target');
  mkdirSync(target, { mode: 0o700 });
  const link = join(scratch, 'link');
  symlinkSync(target, link);
  assert.equal(ensurePrivateSocketsDir(link), null, 'a link someone left there, even to a private directory');

  const file = join(scratch, 'a-file');
  writeFileSync(file, '');
  assert.equal(ensurePrivateSocketsDir(file), null, 'not a directory');

  const ours = join(scratch, 'ours');
  mkdirSync(ours, { mode: 0o700 });
  assert.equal(ensurePrivateSocketsDir(ours, process.getuid() + 1), null, 'owned by somebody else');
  assert.equal(ensurePrivateSocketsDir(join(scratch, 'missing-parent', 'child')), null, 'cannot be created');
});

test('the browser CLI the tests start is the pinned version, installed with the other packages', () => {
  assert.equal(playwrightCliMissing(), false);
  assert.match(playwrightCliMissing('@playwright/cli@0.0.1'), /is not installed/);
});

// ─── The real thing ──────────────────────────────────────────────────────────

async function daemonsOfThisProcess() {
  const { stdout } = await promisify(execFile)('ps', ['-axo', 'pid=,command='], { maxBuffer: 8 * 1024 * 1024 });
  return stdout.split('\n').filter(line => line.includes('cliDaemon.js') && line.includes(`-p${process.pid}-`));
}

test('a browser session that was closed can be opened again, and leaves neither a daemon nor a socket', { skip: !posix ? 'unix sockets only' : playwrightCliMissing() }, async t => {
  // Keep the session registry and sockets private to this test. The CLI may
  // hash a long name, so matching the owner's pid in a file name is unreliable.
  const dir = mkdtempSync('/tmp/melo-playwright-session-reopen-isolated-sockets-');
  const keys = ['PLAYWRIGHT_SOCKETS_DIR', 'PWTEST_SOCKETS_DIR', 'PWTEST_DAEMON_SESSION_DIR'];
  const previous = keys.map(key => [key, process.env[key]]);
  const session = createPlaywrightSession({ sessionName: 'melo-shared', idleCloseMs: -1 });
  t.after(async () => {
    try { await session.close(); }
    finally {
      cleanupStalePlaywrightDaemons();
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const registry = join(scratch, 'sessions');
  process.env.PWTEST_DAEMON_SESSION_DIR = registry;
  const sockets = () => readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isSocket()).map(entry => join(entry.parentPath, entry.name));
  // Open with the old spelling and reopen the same session with the new
  // spelling. Both must select this directory, on Linux as well as macOS.
  let firstPath;
  for (const key of ['PLAYWRIGHT_SOCKETS_DIR', 'PWTEST_SOCKETS_DIR']) {
    delete process.env.PLAYWRIGHT_SOCKETS_DIR;
    delete process.env.PWTEST_SOCKETS_DIR;
    process.env[key] = dir;
    await session.withLock(() => session.navigate('about:blank', 30_000));
    const daemons = await daemonsOfThisProcess();
    assert.equal(daemons.length, 1, key + ' starts one daemon');
    // The browser may own a second socket. The daemon's own registration
    // tells us which live socket proves this session is using the right root.
    const entries = readdirSync(registry, { recursive: true }).filter(file => file.endsWith('.session'));
    assert.equal(entries.length, 1);
    const { name, socketPath } = JSON.parse(readFileSync(join(registry, entries[0]), 'utf8'));
    assert.ok(daemons[0].includes('cliDaemon.js ' + name));
    assert.ok(sockets().includes(socketPath), key + ' selects the private directory');
    firstPath ??= socketPath;
    assert.equal(socketPath, firstPath, 'the reopened session binds the same socket path');
    await session.close();
    assert.deepEqual(await daemonsOfThisProcess(), [], 'close ends the daemon');
    assert.deepEqual(sockets(), [], 'close removes all session sockets');
  }
});
