/**
 * Melo's CDP-attach launcher for a dedicated Chrome instance.
 *
 * Why a separate Chrome instead of using the existing `@playwright/cli`-
 * subprocess path in src/web/playwrightFetcher.js:
 *
 *  • The CLI path launches Chromium itself and manages it via a daemon
 *    process — fragile (orphan daemons were the cause of the 2026-05-04
 *    system-freeze regression) and headless-by-default (anti-bot SPAs +
 *    auth-walled content fail).  This module attaches to a real Chrome
 *    window that the user can see, keep tabs in, and log in to.
 *
 *  • Dedicated profile at `$MELO_HOME/desktop/chrome-profile/` keeps Melo's
 *    Chrome separate from the user's daily Chrome — different
 *    `--user-data-dir` ⇒ different process ⇒ different cookies/storage,
 *    but the user only needs to log in once per site for Melo to use it.
 *    Visible window so the user can SEE what Melo is doing.
 *
 *  • Random debug port + lock file at `$MELO_HOME/desktop/chrome.lock`:
 *    reuses an already-running Melo Chrome across server restarts; if the
 *    lock points at a dead port we clear it and respawn.  Per-MELO_HOME
 *    isolation falls out of the path layout for free.
 *
 * Scope (Stage 1): launcher + reuse semantics only — no Playwright /
 * playwright-core dep yet, no tool wiring.  Stage 2 wires this into
 * fetchUrlTool and webSearchTool as a new tier.  Stage 3 adds interactive
 * browser_* tools (click / fill / wait / snapshot).
 *
 * Env / config:
 *   • MELO_CHROME_BINARY — override Chrome binary path (debugging /
 *     non-macOS / Chromium / Brave / Edge if user wants).
 *   • MELO_CHROME_LAUNCH_TIMEOUT_MS — startup wait budget (default 15s).
 */

import { spawn } from '../../runtime/childProcess.js';
import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync, openSync, closeSync, statSync, readSync } from 'node:fs';
import { join, dirname } from 'node:path';
import net from 'node:net';

import { getMeloHome } from '../../config.js';

const DEFAULT_CHROME_PATHS = {
  darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  linux: '/usr/bin/google-chrome',
  win32: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
};

const DEFAULT_LAUNCH_TIMEOUT_MS = 15_000;
const PORT_PROBE_TIMEOUT_MS = 800;

// ─── Path helpers — capture at call site, never inside async closure ─────────
//
// All path-deriving helpers read getMeloHome() at the call site.  Async
// callers must NOT await first and then re-derive paths — see CLAUDE.md §6.
// The high-level ensureMeloChromeRunning() captures home once and threads
// the resolved paths through.

function chromeProfileDirFor(home) {
  return join(home, 'desktop', 'chrome-profile');
}

function lockFilePathFor(home) {
  return join(home, 'desktop', 'chrome.lock');
}

/**
 * Path to the Chrome stderr log for the current spawn.  Per-port so that
 * concurrent Chromes (different MELO_HOMEs / dev configs at different
 * ports) don't clobber each other's logs.  Opened in 'w' (truncate) on
 * spawn so stale content from a previous Chrome at the same port is
 * wiped — the file's lifecycle is "this Chrome instance only".
 *
 * 2026-05-21 audit #7 round-4 (temp-file fd 重定向, OS daemon 正解):
 * pipe pattern was fundamentally wrong for a detached + long-lived
 * Chrome (round-1/2/3 each hit a different failure mode — EPIPE on
 * Melo restart, event-loop hang, or destabilized browser).  File-fd
 * redirect is the standard daemon shape: spawn opens the file, dups
 * the fd into the child, parent closes its handle.  Chrome writes
 * directly to the file kernel-side; parent never touches the pipe.
 */
function chromeStderrLogPathFor(home, port) {
  return join(home, 'desktop', `chrome-stderr-${port}.log`);
}

// ─── Free-port discovery ─────────────────────────────────────────────────────

async function findFreePortDefault() {
  // Ask the kernel for an unused TCP port by listening on 0 and reading the
  // assigned port back.  We close immediately; the port stays free for
  // Chrome to grab a moment later (small TOCTOU window but in practice
  // fine).
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = /** @type {{ port: number }} */ (srv.address()).port;
      srv.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

// ─── Port reachability probe ────────────────────────────────────────────────

async function isCdpPortReachable(port, fetchImpl, timeoutMs = PORT_PROBE_TIMEOUT_MS) {
  // Chrome exposes /json/version on the debug port once CDP is ready.  We
  // require webSocketDebuggerUrl in the response so a foreign HTTP server
  // happening to bind to the same port doesn't pass as Chrome.
  //
  // Codex G-2b round-7 fix (2026-05-16): clearTimeout in `finally` instead
  // of after the await — fetch / json() throw paths left a delayed
  // setTimeout to fire long after the probe returned false.  Harmless but
  // pollutes the timer queue across many probe cycles.
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/json/version`, { signal: ac.signal });
    if (!res.ok) return false;
    const data = await res.json();
    return Boolean(data?.webSocketDebuggerUrl);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// ─── Lock file (per-MELO_HOME) ───────────────────────────────────────────────

function readLock(lockPath) {
  if (!existsSync(lockPath)) return null;
  try {
    return JSON.parse(readFileSync(lockPath, 'utf8'));
  } catch {
    return null;
  }
}

function writeLock(lockPath, data) {
  mkdirSync(join(lockPath, '..'), { recursive: true });
  writeFileSync(lockPath, JSON.stringify(data, null, 2));
}

function clearLock(lockPath) {
  try {
    unlinkSync(lockPath);
  } catch {
    // already gone — fine
  }
}

// ─── DI seams for tests ──────────────────────────────────────────────────────
//
// Production uses globalThis.fetch / node spawn / net.createServer / fs sync
// APIs directly.  Tests inject deterministic fakes via these setters; setting
// `null` restores the production impl (used in afterEach for hygiene).

let _spawnImpl = spawn;
let _fetchImpl = (...args) => globalThis.fetch(...args);
let _findFreePortImpl = findFreePortDefault;
let _existsSyncImpl = existsSync;
let _nowImpl = () => Date.now();
let _sleepImpl = ms => new Promise(r => setTimeout(r, ms));
let _processKillImpl = (pid, sig) => process.kill(pid, sig);

export function _setDepsForTests(deps = {}) {
  _spawnImpl = deps.spawn || spawn;
  _fetchImpl = deps.fetch || ((...a) => globalThis.fetch(...a));
  _findFreePortImpl = deps.findFreePort || findFreePortDefault;
  _existsSyncImpl = deps.existsSync || existsSync;
  _nowImpl = deps.now || (() => Date.now());
  _sleepImpl = deps.sleep || (ms => new Promise(r => setTimeout(r, ms)));
  _processKillImpl = deps.processKill || ((pid, sig) => process.kill(pid, sig));
}

// ─── Lock reusability ────────────────────────────────────────────────────────
//
// Codex G-2b round-8 closeout (2026-05-16, B-grade finding):
// Just-port-responds-as-CDP is too weak — another Chrome instance / another
// debugger on the same port could pass the probe.  We need to verify the
// lock points at OUR Chrome before reusing.  Three independent checks:
//
//   1. profileDir match — the lock was written by a launcher for this same
//      MELO_HOME (defense in depth; cross-home shouldn't happen due to
//      per-home lock paths but guards against corrupt lock files).
//   2. PID liveness via `process.kill(pid, 0)` — signal 0 sends no signal,
//      just probes existence.  ESRCH = process dead, lock is stale.
//   3. CDP port responds as Chrome — existing check.
//
// EPERM from process.kill(pid, 0) means the process is alive but owned by
// a different user; we treat as alive (don't fail reuse — the typical
// macOS / Linux desktop case is single-user anyway).

async function isLockReusable(lock, expectedProfileDir, fetchImpl, killImpl) {
  if (!lock?.port || !lock?.pid) return false;
  // PID liveness check
  try {
    killImpl(lock.pid, 0);
  } catch (err) {
    if (err?.code === 'ESRCH') return false;
    // EPERM / other → treat as alive (defensive)
  }
  // CDP port responds with webSocketDebuggerUrl
  if (!await isCdpPortReachable(lock.port, fetchImpl)) return false;
  // Codex round-11 C 闭环 (2026-05-16): profileDir handling has THREE
  // sub-cases, not two.  Force-respawning on missing profileDir broke
  // the common upgrade case where the OLD Melo Chrome is still alive
  // and holding the profile-dir lock — the new spawn would fail to
  // acquire the same profile dir, never bring CDP up, and the caller
  // would time out.
  //   • missing profileDir + PID alive + port responds → legacy lock from
  //     a pre-round-10 Melo, treat as reusable; the public caller MUST
  //     backfill the profileDir field so future calls take the strict
  //     three-predicate path.  The lock path itself ($MELO_HOME-scoped)
  //     already implies it's our Chrome, which combined with PID + port
  //     liveness is sufficient evidence.
  //   • present profileDir matching expected → reusable.
  //   • present profileDir but mismatch → not reusable (corrupt or
  //     manually-edited lock, or someone wrote a foreign lock here).
  if (!lock.profileDir) return true;
  return lock.profileDir === expectedProfileDir;
}

// ─── Public API ──────────────────────────────────────────────────────────────

export function detectChromeBinary() {
  const override = process.env.MELO_CHROME_BINARY;
  if (override) return override;
  return DEFAULT_CHROME_PATHS[process.platform] || null;
}

// In-process singleflight keyed by MELO_HOME (Codex G-2b round-7 fix +
// round-8 closeout, 2026-05-16): concurrent callers when no lock exists
// used to each pick a free port and spawn Chrome against the SAME profile
// dir — Chrome rejects the second one (profile lock) and the orphan window
// becomes an unrecorded zombie.  Round-7 introduced a global single
// promise; round-8 caught that that broke per-MELO_HOME isolation (two
// callers with different MELO_HOMEs got the same Chrome).  Now keyed by
// home so:
//   • Same MELO_HOME concurrent → join existing launch (zero respawn).
//   • Different MELO_HOMEs concurrent → independent launches, separate
//     profileDirs + locks.
//
// Trade-offs (acknowledged):
//   • Followers' signals don't abort the launch — only the owner's signal
//     does.  If a follower aborts, they still wait for the shared launch
//     to complete (or fail).  Acceptable for v1; the only way a follower
//     gets "stuck" is if the owner's launch hangs near the launchTimeout
//     boundary.
//   • Cross-process race (two Melo processes starting at the same time on
//     the same MELO_HOME): not addressed here.  The lock-file probe handles
//     reuse once one process writes it; the race window is bounded by
//     spawn-to-port-up time.  Doc'd as a known limit.
//   • Same-home concurrent with different chromePath/extraArgs: first
//     caller's params win, follower gets the same result.  Mirrors
//     lock-file reuse semantics (whichever process spawned first writes
//     the lock, others reuse).  User can `clearMeloChromeLock()` to force
//     a fresh launch with new params.
const _activeLaunches = new Map();

/**
 * Idempotent.  If a previous Melo Chrome is still alive on its lock-file
 * port, reuse it (returns `reused: true`).  Otherwise spawns a fresh
 * detached Chrome with `--user-data-dir=<profile>` + a random debug port,
 * waits up to MELO_CHROME_LAUNCH_TIMEOUT_MS for CDP to come up, writes
 * the lock and returns connection info.
 *
 * Concurrent invocations on the same MELO_HOME await a single in-flight
 * launch (see `_activeLaunches`).  Different MELO_HOMEs spawn
 * independently.
 *
 * Returns: `{ port, pid, reused, profileDir, lockPath }`
 *
 * Throws: if the Chrome binary isn't found, if the spawn itself fails
 * (binary not executable / permission denied / etc), or if CDP doesn't
 * come up before the timeout.  All three should be caught by the caller
 * and routed to a non-real-browser tier.
 */
export async function ensureMeloChromeRunning(opts = {}) {
  // CLAUDE.md §6: capture home synchronously at the public entry so the
  // singleflight key + every downstream path is bound to this caller's
  // MELO_HOME, not whatever the env happens to be when an async tick
  // resumes inside _ensureMeloChromeRunningInner.
  const home = getMeloHome();
  const existing = _activeLaunches.get(home);
  if (existing) return existing;
  const launch = (async () => {
    try {
      return await _ensureMeloChromeRunningInner({ ...opts, _capturedHome: home });
    } finally {
      _activeLaunches.delete(home);
    }
  })();
  _activeLaunches.set(home, launch);
  return launch;
}

async function _ensureMeloChromeRunningInner({
  chromePath,
  signal,
  launchTimeoutMs,
  extraArgs = [],
  _capturedHome,
} = {}) {
  // CLAUDE.md §6: home was captured at the public entry (passed in as
  // _capturedHome).  Inner must NOT re-read getMeloHome() — that would
  // open a window for cross-home leakage between the public entry's
  // singleflight bucketing and the path derivation here.  Defensive
  // fallback in the rare case inner is called without a captured home
  // (test misuse / direct invocation).
  const home = _capturedHome || getMeloHome();
  const profileDir = chromeProfileDirFor(home);
  const lockPath = lockFilePathFor(home);
  const binary = chromePath || detectChromeBinary();
  const timeoutMs = Number(launchTimeoutMs || process.env.MELO_CHROME_LAUNCH_TIMEOUT_MS || DEFAULT_LAUNCH_TIMEOUT_MS);

  // 1. Check existing lock for a still-alive Chrome we can reuse.  Per
  // isLockReusable: requires PID alive + CDP port responds as Chrome +
  // (profileDir match OR profileDir absent = legacy upgrade case).
  // Defends against port reuse by an unrelated process (Codex round-8
  // B finding) while still letting pre-round-10 Melo locks be migrated
  // rather than force-respawned (Codex round-11 C closeout).
  const existing = readLock(lockPath);
  if (existing && await isLockReusable(existing, profileDir, _fetchImpl, _processKillImpl)) {
    // Backfill profileDir if the lock was written by a pre-round-10 Melo.
    // After this one-time migration, future calls take the strict
    // three-predicate path with profileDir match required.
    if (!existing.profileDir) {
      writeLock(lockPath, { ...existing, profileDir });
    }
    return {
      port: existing.port,
      pid: existing.pid || null,
      reused: true,
      profileDir,
      lockPath,
    };
  }
  if (existing) {
    // Stale lock — Chrome died, port stolen, or profileDir mismatch.
    // Clear and respawn.
    clearLock(lockPath);
  }

  // 2. Validate Chrome binary BEFORE spending a port + spawning.  Distinct
  // error string so the caller can show the user a clear "install Chrome
  // or set MELO_CHROME_BINARY" message instead of a generic spawn failure.
  if (!binary) {
    throw new Error(`Chrome binary path unknown for platform ${process.platform} — set MELO_CHROME_BINARY`);
  }
  if (!_existsSyncImpl(binary)) {
    throw new Error(`Chrome binary not found at ${binary} — install Google Chrome or set MELO_CHROME_BINARY`);
  }

  // 3. Pick a free port + ensure profile dir exists.
  const port = await _findFreePortImpl();
  mkdirSync(profileDir, { recursive: true });

  // 2026-05-21 audit #7 round-4 (temp-file fd 重定向): open a per-port
  // stderr log file in 'w' (truncate) mode and hand the fd to the child
  // via stdio[2].  Child dup's the fd; we close our handle immediately
  // after spawn.  Chrome writes stderr directly to the file
  // kernel-side — parent process never touches the pipe, so:
  //   • Melo restart doesn't EPIPE Chrome (no pipe to close)
  //   • No active 'data' listener pinning Node's event loop
  //   • Stale content from a previous Chrome at the same port is wiped
  //     by the truncate, so the tail we read on next failure is always
  //     from THIS spawn (not a previous one's noise)
  // On spawn-fail/timeout/abort the throw paths read the file's tail
  // and surface it in the error message for actionable diagnostic.
  // Best-effort: if openSync throws (disk full, permission denied, etc)
  // we fall back to 'ignore' silently — better to lose diagnostic than
  // fail spawn for a non-critical reason.
  const stderrLogPath = chromeStderrLogPathFor(home, port);
  let stderrFd = -1;
  try {
    mkdirSync(dirname(stderrLogPath), { recursive: true });
    stderrFd = openSync(stderrLogPath, 'w');
  } catch {
    stderrFd = -1; // fall through to stdio: 'ignore'
  }

  // 4. Spawn Chrome detached so it survives Melo restarts.  Visible window
  // (no --headless) so the user can see what Melo is doing and intervene
  // (close tabs, log in to a site, etc).
  const args = [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--no-service-autorun',
    '--disable-background-networking',
    ...extraArgs,
  ];
  // 2026-05-21 audit #7 round-4 follow-up (Codex B 🟡): wrap spawn +
  // unref in try/finally so a SYNCHRONOUSLY-thrown spawn error (rare —
  // most spawn failures come via the 'error' event — but possible:
  // ENOEXEC on some platforms, oversized args, etc) still closes the
  // parent's fd.  Async error path (the more common one) still goes
  // through the existing closeSync after spawn returns.
  let child;
  try {
    child = _spawnImpl(binary, args, {
      detached: true,
      stdio: stderrFd >= 0
        ? ['ignore', 'ignore', stderrFd]
        : 'ignore',
    });
    child.unref();
  } catch (err) {
    // Parent's fd is the only ref now (child never existed).  Close it
    // before re-throwing so we don't leak it.
    if (stderrFd >= 0) {
      try { closeSync(stderrFd); } catch { /* best-effort */ }
    }
    throw err;
  }

  // Close our fd — child has dup'd it.  After this point, only the
  // child holds an fd to the file; parent never touches it.  This is
  // what makes the pattern safe across Melo restarts (no pipe held).
  if (stderrFd >= 0) {
    try { closeSync(stderrFd); } catch { /* best-effort */ }
  }

  // Tail reader — best-effort.  Called from spawn-fail / timeout / abort
  // throw paths to surface Chrome's startup diagnostics in the thrown
  // error.  Last 5 non-empty lines, bounded message size.  If the file
  // doesn't exist or read fails, returns empty string (no value lost
  // beyond what the pre-#7 'stdio: ignore' baseline gave).
  const readStderrTail = () => {
    if (stderrFd < 0) return ''; // fallback path was used
    try {
      // 2026-05-21 audit #7 round-4 follow-up (Codex B 🟡): bound the
      // read size.  Chrome can write stderr for its entire lifetime
      // (potentially MB-sized over weeks if GPU log spam is on).
      // Reading the full file just to take the last 5 lines is
      // wasteful + risky (memory spike on a runaway log).  Open the
      // file, stat it, and seek to read only the tail window.
      const STDERR_TAIL_WINDOW = 16 * 1024; // 16KB — comfortably 100+ lines
      const stat = statSync(stderrLogPath);
      const total = stat.size;
      const start = Math.max(0, total - STDERR_TAIL_WINDOW);
      let content;
      if (start === 0) {
        // File fits in window — read whole thing.
        content = readFileSync(stderrLogPath, 'utf8');
      } else {
        const fd = openSync(stderrLogPath, 'r');
        try {
          const buf = Buffer.alloc(total - start);
          readSync(fd, buf, 0, buf.length, start);
          content = buf.toString('utf8');
        } finally {
          try { closeSync(fd); } catch { /* best-effort */ }
        }
      }
      const lines = content.split('\n').filter(l => l.trim());
      if (lines.length === 0) return '';
      const tail = lines.slice(-5);
      return `\n  Chrome stderr (last ${tail.length} line${tail.length === 1 ? '' : 's'} from ${stderrLogPath}):\n` +
        tail.map(l => `    ${l}`).join('\n');
    } catch {
      return '';
    }
  };

  // Codex G-2b round-7 fix (2026-05-16): an unhandled 'error' event on the
  // child (binary present but non-executable, permission denied, ulimit
  // exhausted, etc) crashes the whole Node process.  Stash on the child
  // and surface inside the polling loop so the caller gets a clean throw
  // and the rest of Melo (server, chat, etc) stays up.
  let spawnError = null;
  if (typeof child.on === 'function') {
    child.on('error', err => {
      spawnError = err;
    });
  }

  // killSpawnedChild — bounded best-effort cleanup, used in BOTH the abort
  // and timeout paths.  Signal abort means "user said Stop"; we kill the
  // (still-launching) Chrome so no phantom window remains.  Timeout means
  // "Chrome never reported CDP ready"; same — kill it, the next attempt
  // gets a fresh respawn rather than racing against a partially-up zombie.
  // We do NOT kill in the reuse path above (lock-file hit) because that
  // Chrome was launched by an earlier session and the user may be using
  // its tabs.
  const killSpawnedChild = () => {
    try { child.kill?.('SIGTERM'); } catch { /* ignore — best effort */ }
  };

  // 5. Wait for CDP to come up, polling every 400ms until timeout.  The
  // signal lets a caller (e.g. tool gate Stop) cancel a slow startup.
  const deadline = _nowImpl() + timeoutMs;
  while (_nowImpl() < deadline) {
    if (signal?.aborted) {
      killSpawnedChild();
      throw new DOMException('Aborted', 'AbortError');
    }
    if (spawnError) {
      killSpawnedChild();
      throw new Error(
        `Chrome failed to spawn at ${binary}: ${spawnError?.message || spawnError}` +
        readStderrTail(),
      );
    }
    if (await isCdpPortReachable(port, _fetchImpl)) {
      writeLock(lockPath, { port, pid: child.pid || null, startedAt: _nowImpl(), profileDir });
      return { port, pid: child.pid || null, reused: false, profileDir, lockPath };
    }
    await _sleepImpl(400);
  }

  // 6. Startup timed out.  Kill the child (might still be coming up but at
  // this point it's been > launchTimeoutMs and the user is already
  // waiting; better a clean re-try than a half-up race).  Caller falls
  // back to a non-CDP tier.
  killSpawnedChild();
  throw new Error(
    `Chrome CDP port ${port} did not respond within ${timeoutMs}ms (binary=${binary})` +
    readStderrTail(),
  );
}

// Test-only: reset the singleflight latches.  Lets afterEach hooks recover
// from a test that left a launch promise dangling (rejected promise nobody
// awaited, etc) so the next test sees a clean state.
export function _resetActiveLaunchForTests() {
  _activeLaunches.clear();
}

/**
 * Read the current lock without launching — used by status / diagnostics
 * code that wants to know "is Melo Chrome alive right now" without
 * accidentally spawning one.  Returns `null` if no lock or lock points
 * at a dead port.
 */
export async function probeMeloChrome() {
  const home = getMeloHome();
  const lockPath = lockFilePathFor(home);
  const profileDir = chromeProfileDirFor(home);
  const existing = readLock(lockPath);
  if (!existing?.port) return null;
  if (await isLockReusable(existing, profileDir, _fetchImpl, _processKillImpl)) {
    return { port: existing.port, pid: existing.pid || null, lockPath };
  }
  return null;
}

/**
 * Drop the lock file without killing Chrome.  Used by stage-2 / 3 code
 * when it wants to force a fresh launch on the next call (e.g. user has
 * rotated their profile dir).  Caller's responsibility to close any open
 * playwright-core connection before calling.
 */
export function clearMeloChromeLock() {
  const home = getMeloHome();
  clearLock(lockFilePathFor(home));
}

// Re-export low-level helpers under the `_internals` shape — same
// convention as src/services/search/apiDirect.js so test files don't
// re-derive private logic.
export const _internals = {
  DEFAULT_CHROME_PATHS,
  chromeProfileDirFor,
  lockFilePathFor,
  chromeStderrLogPathFor,
  isCdpPortReachable,
  readLock,
  writeLock,
  clearLock,
};
