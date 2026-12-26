/**
 * Shared Playwright CLI fetcher.
 *
 * Used by:
 *   - web_search tool   → SERP scraping + content enrichment  (session 'melo-search')
 *   - fetch_url tool    → 3rd-layer fallback for SPA / JS-rendered pages
 *                         (session 'melo-shared' — default)
 *   - pdf tool          → HTML → PDF printing                 (session 'melo-pdf')
 *
 * Single-browser process model per named session: each session drives ONE
 * persistent browser window. All navigate→eval sequences within a session
 * MUST go through that session's lock, because concurrent callers would
 * stomp on each other's page state. Different sessions (e.g. melo-search
 * vs melo-shared) don't share a browser and so don't share a lock — they
 * can run concurrently.
 *
 * Availability is cached in-process per session; first call pays the
 * ~1s `--version` cost.
 *
 * History: the bottom module-level exports (`runPlaywrightCli`, `withPwLock`,
 * `pwNavigate`, `isPlaywrightCliAvailable`, `fetchPageViaPlaywright`) bind
 * to the `melo-shared` session for backward compatibility with
 * fetchUrlTool.js. webSearchTool.js creates its own session via
 * `createPlaywrightSession({ sessionName: 'melo-search' })` so the two
 * don't fight for the same browser window.
 */

import { execFile, execFileSync } from '../runtime/childProcess.js';
import { childEnvironment } from '../runtime/childEnvironment.js';
import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { selectOwnedDaemonPids } from '../runtime/processOwnership.js';
import { debugWarn } from '../debug.js';
import { startFilterProxy } from './filterProxy.js';
import { createNetworkGuard, isAddressError } from './networkGuard.js';
const ownedDaemonNames = new Set();
const runningCliChildren = new Set();
const ownerSuffix = `p${process.pid}-${randomBytes(4).toString('hex')}`;
let closingSessions = false;

// The CLI acknowledges close before its daemon finishes shutting down.
// A completed close must also release the owned session process.
function readProcessTable() {
  return new Promise((resolve, reject) => {
    execFile('ps', ['-axo', 'pid=,uid=,command='], { timeout: 1500, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}

export async function waitForOwnedSessionExit(name, {
  timeoutMs = 5000, now = Date.now,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
  read = readProcessTable, uid = process.getuid?.(),
  terminate,
} = {}) {
  if (!['darwin', 'linux'].includes(process.platform)) return;
  const deadline = now() + timeoutMs;
  const ownership = { uid, ownNames: new Set([name]) };
  for (;;) {
    const pids = selectOwnedDaemonPids(await read(), ownership);
    if (!pids.length) return;
    if (terminate) {
      for (const pid of pids) {
        try { terminate(pid); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      }
      terminate = undefined;
    }
    if (now() >= deadline) throw new Error('Browser session did not finish closing: ' + name);
    await wait(Math.min(50, Math.max(1, deadline - now())));
  }
}

export function cleanupStalePlaywrightDaemons({ includeOrphans = false, onlyOrphans = false } = {}) {
  if (!['darwin', 'linux'].includes(process.platform)) return;
  if (!onlyOrphans) {
    closingSessions = true;
    for (const child of runningCliChildren) {
      try { child.kill('SIGTERM'); } catch {}
    }
  }
  try {
    const table = execFileSync('ps', ['-axo', 'pid=,uid=,command='], { timeout: 1500, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
    const pids = selectOwnedDaemonPids(table, {
      uid: process.getuid(),
      ownNames: onlyOrphans ? new Set() : ownedDaemonNames,
      includeOrphans,
      isAlive: pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } },
    });
    for (const pid of pids) {
      try { process.kill(pid, 'SIGTERM'); } catch {}
    }
  } catch { /* Cleanup is best effort; it never targets another live Melo. */ }
}

const DEFAULT_TIMEOUT_MS = 14_000;
const DEFAULT_MAX_CHARS = 20_000;
const DEFAULT_SESSION_NAME = 'melo-shared';
const DEFAULT_IDLE_CLOSE_MS = 15_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;
// Pin to a known-good version: `@latest` makes npx revalidate
// against the registry on every cold start (network-dependent +
// non-reproducible — different ops boxes can resolve to different
// versions on the same day). The MELO_PLAYWRIGHT_CLI_PACKAGE env
// var is the escape hatch for ops who need to test against a newer
// version. Bump this constant when the pin needs upgrading.
export const PLAYWRIGHT_CLI_PACKAGE = process.env.MELO_PLAYWRIGHT_CLI_PACKAGE || '@playwright/cli@0.1.25';
// Never use the signed runtime (or a user's workspace) as the CLI workspace.
// Resolve the local pin relative to this module, not the isolated child cwd.
// Operator overrides and installations without the CLI retain the npx path.
function cliCommand() {
  if (!process.env.MELO_PLAYWRIGHT_CLI_PACKAGE) {
    const require = createRequire(import.meta.url);
    try {
      const file = require.resolve('@playwright/cli/package.json');
      const { name, version, bin } = require('@playwright/cli/package.json');
      if (name + '@' + version === PLAYWRIGHT_CLI_PACKAGE && bin?.['playwright-cli'])
        return [process.execPath, join(dirname(file), bin['playwright-cli'])];
    } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
    return ['npx', '--prefer-offline', '-y', PLAYWRIGHT_CLI_PACKAGE];
  }
  return ['npx', '-y', PLAYWRIGHT_CLI_PACKAGE];
}
const [executable, ...cliArgs] = cliCommand();

const workDirectories = new Set();
function releaseDirectory(path) {
  if (!workDirectories.has(path)) return;
  try { rmSync(path, { recursive: true, force: true }); workDirectories.delete(path); }
  catch { /* retry at process exit */ }
}
function privateDirectory() {
  const parent = realpathSync(tmpdir());
  const app = process.env.MELO_DESKTOP_BUNDLE;
  if (parent.split(sep).some(segment => segment.toLowerCase().endsWith('.app')) ||
      (app && (parent === app || parent.startsWith(app + sep)))) {
    throw new Error('Browser temporary directory must be outside the application.');
  }
  const path = mkdtempSync(join(parent, 'melo-pw-run-'));
  workDirectories.add(path);
  return path;
}
process.once('exit', () => { for (const path of workDirectories) releaseDirectory(path); });

// ─── Daemon socket directory ─────────────────────────────────────────────────
//
// The CLI originally kept one unix socket per session at
//   <tmpdir>/pw-<8 hex>/cli/<16 hex>-<session name>.sock
// without checking the length. A unix socket path holds 103 bytes on macOS
// (107 on Linux). macOS's temp directory alone is 49, so with Melo's session
// names (`melo-search-p<pid>-<8 hex>`) the kernel cut the path short when the
// daemon bound it. The daemon then looked for its socket under the full name,
// did not find it, and never removed it: every later `open` of that session
// failed with EADDRINUSE. A browser session could be opened ONCE per Melo
// process (after the first idle close, page reading and search lost the
// browser for good, silently), and one dead socket file stayed behind per
// session. Found 2026-11-14 while fixing the PDF tool, by running the CLI.
//
// When the default path does not fit, the CLI is pointed at a short directory
// only this user can enter. Newer CLI releases hash long names and read
// PWTEST_SOCKETS_DIR. Retain the short path for long temp roots and older
// CLI versions, which read PLAYWRIGHT_SOCKETS_DIR.
const SOCKET_PATH_LIMIT = process.platform === 'darwin' ? 103 : 107;

export function defaultSocketPathLength(ownedSessionName, tempDir = tmpdir()) {
  // pw-<8 hex> / cli / <16 hex>-<name>.sock
  return Buffer.byteLength(join(tempDir, 'pw-00000000', 'cli', `0000000000000000-${ownedSessionName}.sock`));
}

// A directory under /tmp is only safe when it is really ours: a real
// directory (not a link someone left there), owned by this user, closed to
// everyone else. Anything else is refused and the CLI keeps its default.
export function ensurePrivateSocketsDir(dir, uid = process.getuid?.()) {
  if (typeof uid !== 'number') return null;
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if (error?.code !== 'EEXIST') return null;
  }
  try {
    const info = lstatSync(dir);
    if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) return null;
    return dir;
  } catch {
    return null;
  }
}

let _socketsEnv;
function playwrightSocketsEnv(ownedSessionName, env) {
  if (process.platform === 'win32') return env;
  // Map either spelling in the sanitized child environment only. Preserve
  // separately configured values when an operator has already supplied both.
  const { PWTEST_SOCKETS_DIR: current, PLAYWRIGHT_SOCKETS_DIR: legacy } = env;
  if (current || legacy) return { ...env, PWTEST_SOCKETS_DIR: current || legacy, PLAYWRIGHT_SOCKETS_DIR: legacy || current };
  if (defaultSocketPathLength(ownedSessionName) <= SOCKET_PATH_LIMIT) return env;
  if (_socketsEnv === undefined) {
    const dir = ensurePrivateSocketsDir(`/tmp/melo-pw-${process.getuid?.()}`);
    if (!dir) debugWarn('playwright', 'no private socket directory; a closed browser session may not reopen');
    _socketsEnv = dir ? { PLAYWRIGHT_SOCKETS_DIR: dir, PWTEST_SOCKETS_DIR: dir } : {};
  }
  return { ...env, ..._socketsEnv };
}

// ─── Pure helper (shared across sessions) ────────────────────────────────────

export function cleanPageText(text) {
  return text
    .replace(/!\[.*?\]\(.*?\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^Title:.*\n/m, '')
    .replace(/^URL Source:.*\n/m, '')
    .replace(/^Markdown Content:.*\n/m, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ─── Session factory ─────────────────────────────────────────────────────────

/**
 * Create an isolated Playwright CLI session. Each session has its own:
 *   - browser window (keyed by `sessionName` via `-s=<name>`)
 *   - availability cache
 *   - mutex chain (navigate→eval serialization)
 *
 * @param {{ sessionName: string, defaultTimeoutMs?: number, defaultMaxChars?: number, debugScope?: string, idleCloseMs?: number }} opts
 * @returns {{
 *   sessionName: string,
 *   runCli: (args: string[], timeoutMs?: number) => Promise<string>,
 *   withLock: <T>(fn: () => Promise<T>) => Promise<T>,
 *   isAvailable: () => Promise<boolean>,
 *   navigate: (url: string, timeoutMs?: number) => Promise<void>,
 *   close: (timeoutMs?: number) => Promise<void>,
 *   closeSoon: (delayMs?: number) => void,
 *   fetchPage: (url: string, opts?: { timeoutMs?: number, maxChars?: number }) => Promise<{ url: string, content: string | null }>,
 * }}
 */
export function createPlaywrightSession({
  sessionName,
  defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
  defaultMaxChars = DEFAULT_MAX_CHARS,
  debugScope = 'playwright',
  idleCloseMs = DEFAULT_IDLE_CLOSE_MS,
} = {}) {
  if (!sessionName) {
    throw new Error('createPlaywrightSession requires a sessionName');
  }
  const ownedSessionName = `${sessionName}-${ownerSuffix}`;
  ownedDaemonNames.add(ownedSessionName);

  let _cliAvailable = null;
  let directory = null;
  let _browserOpen = false;
  let _closeRequested = false;
  let _idleTimer = null;
  let _chain = Promise.resolve();
  // The daemon's browser is out of reach, so its traffic goes through a proxy of ours that asks
  // the network guard about every address. The lock admits one page at a time; its guard applies.
  let _proxy = null;
  let _guard = null;
  async function filtered(guard) {
    _guard = guard || createNetworkGuard();
    _proxy ||= await startFilterProxy({ guard: () => _guard });
    _proxy.blocked.length = 0;
  }

  function clearIdleTimer() {
    if (_idleTimer) {
      clearTimeout(_idleTimer);
      _idleTimer = null;
    }
  }

  function closeSoon(delayMs = idleCloseMs) {
    clearIdleTimer();
    if (delayMs == null || delayMs < 0) return;
    if (!_browserOpen && !_closeRequested) return;
    _closeRequested = true;
    _idleTimer = setTimeout(() => {
      _idleTimer = null;
      close().catch(error => {
        debugWarn(debugScope, `[${sessionName}] idle close failed:`, error?.message || error);
      });
    }, delayMs);
    _idleTimer.unref?.();
  }

  function runCli(args, timeoutMs = defaultTimeoutMs) {
    if (closingSessions) return Promise.reject(new Error('Melo browser session is shutting down.'));
    // A deliberately empty PATH disables external tools. The absolute Node
    // path must not bypass it: daemon ownership checks also need ps.
    if (process.env.PATH === '') return Promise.reject(new Error('Browser CLI requires an executable search path.'));
    clearIdleTimer();
    const command = args?.[0];
    return new Promise((resolve, reject) => {
      const probe = command === '--version';
      const cwd = probe ? privateDirectory() : (directory ??= privateDirectory());
      const child = execFile(
        executable,
        [...cliArgs, `-s=${ownedSessionName}`, '--raw', ...args],
        { cwd, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, env: playwrightSocketsEnv(ownedSessionName, childEnvironment({
          PWD: cwd, INIT_CWD: cwd, PLAYWRIGHT_MCP_OUTPUT_DIR: cwd,
          NODE_NO_WARNINGS: '1', NO_UPDATE_NOTIFIER: '1',
          ...(_proxy ? { PLAYWRIGHT_MCP_PROXY_SERVER: _proxy.url, PLAYWRIGHT_MCP_PROXY_BYPASS: '' } : {}),
        })) },
        (err, stdout) => {
          runningCliChildren.delete(child);
          if (probe) releaseDirectory(cwd);
          if (command !== 'close' && _browserOpen) closeSoon();
          if (err) {
            if (!probe && command !== 'close' && (command === 'open' || err.killed || err.signal || /timed out|timeout/i.test(String(err.message || '')))) {
              _closeRequested = true;
              closeSoon(0);
            }
            return reject(err);
          }
          resolve(stdout || '');
        },
      );
      runningCliChildren.add(child);
      child.stderr?.resume();
    });
  }

  function withLock(fn) {
    const result = _chain.then(() => fn());
    // Swallow error for the chain only — caller still sees it
    _chain = result.catch(() => {});
    return result;
  }

  async function isAvailable() {
    if (_cliAvailable !== null) return _cliAvailable;
    try {
      await runCli(['--version'], 8000);
      _cliAvailable = true;
    } catch (error) {
      debugWarn(debugScope, `[${sessionName}] CLI not available:`, error?.message || error);
      _cliAvailable = false;
    }
    return _cliAvailable;
  }

  async function navigate(url, timeoutMs = defaultTimeoutMs, { guard } = {}) {
    await filtered(guard);
    if (!_browserOpen) {
      // First open: runCli's callback fires while _browserOpen is
      // still false, so its auto-closeSoon branch is skipped. Need
      // explicit closeSoon here AFTER flipping _browserOpen.
      try { await runCli(['open', url], timeoutMs); }
      catch (error) {
        // No child was started when creating the workspace itself failed.
        if (!_closeRequested) await releaseSession();
        throw error;
      }
      _browserOpen = true;
      _closeRequested = false;
      closeSoon();
    } else {
      try {
        // goto: _browserOpen is already true when runCli's callback
        // fires, so its auto-closeSoon already scheduled the timer.
        // No explicit call here (was redundant, removed in self-
        // review of round 14 hygiene fix).
        await runCli(['goto', url], timeoutMs);
      } catch (error) {
        debugWarn(debugScope, `[${sessionName}] goto failed, retrying with open for ${url}:`, error?.message || error);
        // Fallback open: same logic as first open above —
        // _browserOpen was already true going in but runCli error
        // path ran first, leaving it ambiguous; re-flip + re-
        // schedule explicitly.
        await runCli(['open', url], timeoutMs);
        _browserOpen = true;
        _closeRequested = false;
        closeSoon();
      }
    }
  }

  async function releaseSession() {
    const proxy = _proxy;
    _proxy = _guard = null;
    releaseDirectory(directory);
    directory = null;
    await proxy?.close();
  }

  async function close(timeoutMs = DEFAULT_CLOSE_TIMEOUT_MS) {
    const result = _chain.then(async () => {
      clearIdleTimer();
      if (!_browserOpen && !_closeRequested) return releaseSession();
      try {
        await runCli(['close'], timeoutMs);
        await waitForOwnedSessionExit(ownedSessionName, { timeoutMs });
      } catch (error) {
        debugWarn(debugScope, `[${sessionName}] CLI close failed:`, error?.message || error);
        // A stalled CLI can leave its daemon behind. Recheck its exact session and
        // owner before signalling, then wait for exit before allowing another open.
        _closeRequested = true;
        await waitForOwnedSessionExit(ownedSessionName, { timeoutMs, terminate: pid => process.kill(pid, 'SIGTERM') });
      }
      _browserOpen = false;
      _closeRequested = false;
      await releaseSession();
    });
    _chain = result.catch(() => {});
    return result;
  }

  async function fetchPage(url, opts = {}) {
    const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs;
    const maxChars = opts.maxChars ?? defaultMaxChars;
    // The address the page itself went to, when the proxy refused it. A refused image or script is not one.
    const refusedPage = async () => {
      const refused = (_proxy?.blocked || []).filter(entry => isAddressError(entry.error));
      if (!refused.length) return null;
      const href = await runCli(['eval', 'location.href'], timeoutMs).then(raw => { try { return JSON.parse(raw); } catch { return raw.trim(); } }).catch(() => 'chrome-error:');
      return (/^https?:/i.test(href) ? refused.find(entry => entry.url === href) : refused.at(-1))?.error || null;
    };
    return withLock(async () => {
      try {
        await navigate(url, timeoutMs, { guard: opts.guard });
        const waitAndExtract = `(async () => {
          const get = () => (document.body?.innerText || '').trim();
          let prev = get();
          for (let i = 0; i < 6; i++) {
            await new Promise(r => setTimeout(r, 500));
            const cur = get();
            if (cur.length > 200 && cur.length === prev.length) break;
            prev = cur;
          }
          return get();
        })()`;
        const raw = await runCli(['eval', waitAndExtract], timeoutMs);
        let text = raw;
        try {
          text = JSON.parse(raw);
        } catch {
          // raw may already be a plain string — accept as-is
        }
        const blocked = await refusedPage();
        if (blocked) return { url, content: null, blocked };
        if (!text || typeof text !== 'string' || text.length < 50) {
          debugWarn(debugScope, `[${sessionName}] empty/short content for ${url} (length=${text?.length || 0})`);
          return { url, content: null };
        }
        const clean = cleanPageText(text);
        return { url, content: clean.slice(0, maxChars) };
      } catch (error) {
        const blocked = await refusedPage();
        debugWarn(debugScope, `[${sessionName}] page fetch failed for ${url}:`, error?.message || error);
        closeSoon(0);
        return { url, content: null, ...(blocked ? { blocked } : {}) };
      }
    });
  }

  return { sessionName, runCli, withLock, isAvailable, navigate, close, closeSoon, fetchPage };
}

// ─── Default (melo-shared) session — back-compat exports ─────────────────────
//
// fetchUrlTool.js imports { fetchPageViaPlaywright, isPlaywrightCliAvailable }
// from here and assumes the shared session. Preserve that surface so the
// consolidation is zero-behavior-change for existing callers.

const _defaultSession = createPlaywrightSession({
  sessionName: DEFAULT_SESSION_NAME,
  debugScope: 'playwright',
});

export const runPlaywrightCli = _defaultSession.runCli;
export const withPwLock = _defaultSession.withLock;
export const isPlaywrightCliAvailable = _defaultSession.isAvailable;
export const pwNavigate = _defaultSession.navigate;
export const closePlaywrightSession = _defaultSession.close;
export const closePlaywrightSessionSoon = _defaultSession.closeSoon;
export const fetchPageViaPlaywright = _defaultSession.fetchPage;
