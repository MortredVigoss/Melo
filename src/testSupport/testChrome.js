// Finds and starts the browser for browser tests and the browser acceptance scripts.
//
// 2026-10-19 daily-gate hang: Google Chrome passes its stdout/stderr on to
// helpers that outlive the browser — chrome_crashpad_handler and the
// GoogleUpdater processes it wakes (`--server`, `--crash-handler`), which are
// reparented to launchd in process groups of their own. Playwright pipes the
// browser's stdout/stderr and resolves browser.close() only after the
// child's 'close' event, that is once every holder of those pipes is gone.
// Whenever the updater ran, close() waited for it (minutes, observed with
// lsof): desktop-ui/liveRun.browser.test.js never reached its server SIGTERM,
// node --test killed the file at 120 s and left the Melo server orphaned.
//
// The browser therefore starts through a /bin/sh trampoline that execs Chrome
// with stdout/stderr appended to a log file in a per-process temp directory.
// exec keeps the pid, so Playwright's process-group kill still applies, and
// keeps fds 3/4, the --remote-debugging-pipe Playwright actually talks over.
// Whatever Chrome spawns inherits the log file, never Playwright's pipes.
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

// Installed Chrome, by platform.
const SYSTEM_CHROME = {
  darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
  linux: ['/opt/google/chrome/chrome', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'],
};
const HOME = homedir();

/** Where scripts/install-test-browser.js puts its browser: a per-user cache, outside every checkout. */
export function testBrowserCache(env = process.env, home = HOME) {
  return join(env.XDG_CACHE_HOME || join(home, '.cache'), 'melo', 'test-browser');
}
// The installed version is one directory in the cache. A new version gets a new
// directory, so a checkout never runs a browser it was not tested with.
export const TEST_BROWSER_VERSION = '158.0.1';
export const installedTestBrowser = (cache = testBrowserCache()) => join(cache, TEST_BROWSER_VERSION, 'chrome');

export const NO_TEST_BROWSER = '这台机器没有测试用的浏览器。Linux 上运行 node scripts/install-test-browser.js，Mac 上安装 Google Chrome。';

/**
 * The browser the tests use, or null: MELO_TEST_CHROME as given, then the
 * machine's own Chrome, then the one install-test-browser.js put in the cache.
 */
export function findTestBrowser({ env = process.env, platform = process.platform, home = HOME, exists = existsSync } = {}) {
  if (env.MELO_TEST_CHROME) return env.MELO_TEST_CHROME;
  return [...(SYSTEM_CHROME[platform] || []), installedTestBrowser(testBrowserCache(env, home))].find(path => exists(path)) || null;
}

// A runner on GitHub prepares its own browser, so a missing one there is a
// broken environment and never a reason to leave tests out.
export const browserRequired = (env = process.env) => env.GITHUB_ACTIONS === 'true' || env.CI === 'true';

/** Test files that cannot do anything without a browser. */
export const isBrowserTest = path => /\.browser\.test\.[cm]?js$/.test(path);

// Chromium on Linux replaces every non-ASCII download name when the locale is
// not UTF-8, and a bare container often has no locale at all.
export function localeLine(env = process.env, platform = process.platform) {
  return platform === 'linux' && !/utf-?8/i.test(env.LC_ALL || env.LC_CTYPE || env.LANG || '') ? 'export LC_ALL=C.UTF-8\n' : '';
}

const shellQuote = value => `'${String(value).replace(/'/g, `'\\''`)}'`;
const trampolines = new Map();
let directory = null;

/** Path of an executable that runs `executablePath` with stdout/stderr sent to a log file. */
export function testChromeExecutable(executablePath = findTestBrowser()) {
  if (!executablePath) throw new Error(NO_TEST_BROWSER);
  const existing = trampolines.get(executablePath);
  if (existing) return existing;
  if (!directory) {
    directory = mkdtempSync(join(tmpdir(), 'melo-test-chrome-'));
    process.once('exit', () => { try { rmSync(directory, { recursive: true, force: true }); } catch { /* best effort */ } });
  }
  const name = `chrome-${trampolines.size}`;
  const script = join(directory, `${name}.sh`);
  writeFileSync(script, `#!/bin/sh\n${localeLine()}exec ${shellQuote(executablePath)} "$@" >>${shellQuote(join(directory, `${name}.log`))} 2>&1\n`);
  chmodSync(script, 0o755);
  trampolines.set(executablePath, script);
  return script;
}

/** chromium.launch() for tests: headless by default, Chrome's stdio detached from Playwright. */
export function launchTestChrome(chromium, { executablePath, ...options } = {}) {
  return chromium.launch({ headless: true, ...options, executablePath: testChromeExecutable(executablePath || undefined) });
}
