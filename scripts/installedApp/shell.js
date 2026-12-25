// Starts an installed Melo.app for scripts/check-installed-app.js, apart from
// the user's own: another data folder, another port, a web page without stored
// data, and preferences that are only read from the arguments. The driver
// (driver.m) then presses what a user would press.
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCAL_API_TOKEN_HEADER, readLocalApiToken } from '../../src/web/localApiAuth.js';
import { freePortPair, isAlive } from '../desktop-lifecycle-fixture.js';
import { CheckError, until } from './steps.js';

const DRIVER = fileURLToPath(new URL('./driver.m', import.meta.url));
// What a program needs to run as this user. Everything else stays behind: keys,
// addresses of model services and Melo's own switches.
const KEPT = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', '__CF_USER_TEXT_ENCODING'];

export function isolatedEnvironment({ home, port, env = process.env }) {
  return {
    ...Object.fromEntries(KEPT.filter(name => env[name]).map(name => [name, env[name]])),
    MELO_HOME: home, MELO_DESKTOP_PORT: String(port), MELO_NODE_PATH: process.execPath, CODEX_HOME: join(home, 'codex'),
    // No stored page data, no watchers for other programs. The page still has to show its token.
    MELO_TEST_MODE: '1', MELO_LOCAL_API_AUTH: 'required', MELO_DESKTOP_PET_DISABLED: '1', MELO_MEMORY_RUNTIME: '0', MELO_DREAMING_ENABLED: '0',
  };
}

// macOS reads these before the saved preferences and never saves them.
export const PREFERENCES = ['-melo.closeBehavior', 'quit', '-melo.notifications', '1',
  '-ApplePersistenceIgnoreState', 'YES', '-NSQuitAlwaysKeepsWindows', 'NO'];

export function buildDriver(binary, directory) {
  const output = join(directory, 'driver.dylib');
  const [arch] = execFileSync('xcrun', ['lipo', '-archs', binary], { encoding: 'utf8' }).trim().split(' ');
  execFileSync('xcrun', ['clang', '-dynamiclib', '-fobjc-arc', '-arch', arch, '-framework', 'AppKit', '-framework', 'WebKit', '-framework', 'UserNotifications', DRIVER, '-o', output], { stdio: ['ignore', 'ignore', 'pipe'] });
  return output;
}

/** One running Melo. `home` survives it, so the next start continues where this one stopped. */
export async function startShell({ binary, driver, home }) {
  const port = await freePortPair();
  const child = spawn(binary, PREFERENCES, {
    env: { ...isolatedEnvironment({ home, port }), DYLD_INSERT_LIBRARIES: driver }, stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
  });
  let ended = null, serverPid = null, serial = 0, received = '';
  const waiting = new Map(), channel = child.stdio[3];
  const finish = result => { ended ??= result; for (const { reject } of waiting.values()) reject(new CheckError('Melo 已经退出')); waiting.clear(); };
  child.once('error', error => finish({ error }));
  child.once('exit', (code, signal) => finish({ code, signal }));
  channel.on('error', () => {});
  channel.setEncoding('utf8').on('data', chunk => {
    received += chunk;
    for (let end; (end = received.indexOf('\n')) >= 0; received = received.slice(end + 1)) {
      const row = JSON.parse(received.slice(0, end)), call = waiting.get(row.id);
      waiting.delete(row.id);
      if (row.error) call?.reject(new CheckError(`窗口没有照做：${row.error}`)); else call?.accept(row);
    }
  });
  const call = (action, values = {}) => new Promise((accept, reject) => {
    if (ended) { reject(new CheckError('Melo 已经退出')); return; }
    const id = ++serial, timer = setTimeout(() => { waiting.delete(id); reject(new CheckError('窗口 15 秒没有回应')); }, 15_000);
    const settle = done => value => { clearTimeout(timer); done(value); };
    waiting.set(id, { accept: settle(accept), reject: settle(reject) });
    channel.write(`${JSON.stringify({ id, action, ...values })}\n`);
  });

  const base = `http://127.0.0.1:${port}`;
  let token = '';
  async function request(method, path, body) {
    const response = await fetch(base + path, { method, headers: { 'content-type': 'application/json', [LOCAL_API_TOKEN_HEADER]: token }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!response.ok) throw new CheckError(`${path} 返回 ${response.status}`);
    return response.json();
  }
  const settled = () => new Promise(done => setTimeout(done, 700));
  const shell = {
    api: { get: path => request('GET', path), post: (path, body = {}) => request('POST', path, body) },
    script: async source => (await call('script', { source })).value,
    state: () => call('state'),
    // The window hears about a new or ended task a moment after the page does.
    close: async () => { await settled(); await call('close'); }, quit: async () => { await settled(); await call('quit'); }, reopen: () => call('reopen'), press: title => call('press', { title }),
    notificationsAllowed: async () => (await call('notifications')).allowed,
    running: () => !ended,
    serverRunning: () => Boolean(serverPid) && isAlive(serverPid),
    ended: () => ended,
    /** Whatever happened before, nothing of this Melo is left running. */
    async dispose() {
      if (!ended) {
        child.kill('SIGTERM');
        const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
        if (!ended) await once(child, 'exit').catch(() => {});
        clearTimeout(timer);
      }
      channel.destroy();
      // The server follows its window; this is for one that does not.
      for (const end = Date.now() + 8000; shell.serverRunning() && Date.now() < end;) await new Promise(done => setTimeout(done, 100));
      if (shell.serverRunning()) process.kill(serverPid, 'SIGKILL');
    },
  };
  try {
    await until('Melo 窗口打开', async () => {
      if (ended) throw new CheckError(ended.error ? `Melo 打不开：${ended.error.code || ended.error.message}` : 'Melo 一打开就退出了');
      return (await call('state')).ready;
    }, 30_000);
    const health = await until('Melo 的服务启动', async () => {
      if (ended) throw new CheckError('Melo 在启动时退出了');
      return fetch(`${base}/api/health`).then(response => response.json()).catch(() => null);
    }, 40_000);
    // Before anything is sent: this must be the Melo with the temporary data folder.
    if (health.runtime?.home !== home) throw new CheckError('打开的 Melo 没有使用临时资料，已经停下，没有做任何操作');
    serverPid = health.runtime.pid;
    token = await readLocalApiToken(join(home, 'desktop/local-api-token'));
    await until('Melo 的页面显示出来', async () => JSON.parse(await shell.script("JSON.stringify(Boolean(document.querySelector('#composer')))").catch(() => null) ?? 'false'), 40_000);
    return shell;
  } catch (error) { await shell.dispose(); throw error; }
}
