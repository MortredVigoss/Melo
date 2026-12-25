// The real desktop server over a throwaway MELO_HOME, as the desktop app starts it.
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCAL_API_TOKEN_HEADER, readLocalApiToken } from '../../web/localApiAuth.js';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
// The server ends itself 5 seconds after SIGTERM when requests are still open.
const START_TIMEOUT = 30_000, STOP_TIMEOUT = 10_000;
// A developer's shell and Codex login must never reach a journey: it would talk
// to a real provider, or behave differently from machine to machine.
const PRODUCT_ENV = /^(?:MELO|OPENAI|ANTHROPIC|CODEX)_/;

/**
 * `entry` is the server file. The test names it itself (`src/server.js`)
 * because the gate finds the tests that start the server from their source.
 * `codexLogin` is the login file of the ChatGPT connection, for a journey that uses one.
 * `signal` gives up a start that hangs.
 */
export async function startMelo({ entry, config, state, env = {}, codexLogin, signal }) {
  if (!entry) throw new Error("startMelo needs entry: 'src/server.js'");
  const home = await realpath(await mkdtemp(join(tmpdir(), 'melo-e2e-')));
  if (config) await writeFile(join(home, 'config.json'), JSON.stringify(config));
  if (state) { await mkdir(join(home, 'desktop')); await writeFile(join(home, 'desktop/state.json'), JSON.stringify(state)); }
  if (codexLogin) { await mkdir(join(home, 'codex')); await writeFile(join(home, 'codex/auth.json'), JSON.stringify(codexLogin)); }
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !PRODUCT_ENV.test(name)));
  const problems = [];
  let child = null, closed = null, killed = null, log = '', disposed = false;

  async function start() {
    // A journey can be stopped while it restarts the server.
    if (disposed) throw new Error('Melo was already disposed');
    const running = spawn(process.execPath, [entry, '--host', '127.0.0.1', '--port', '0'], {
      cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...inherited, MELO_MEMORY_RUNTIME: '0', MELO_DREAMING_ENABLED: '0', ...env, CODEX_HOME: join(home, 'codex'), MELO_HOME: home, MELO_TEST_MODE: '1' },
    });
    child = running;
    closed = new Promise(done => { running.once('close', done); running.once('error', done); });
    running.once('exit', (code, signal) => { if (running !== killed && (code || signal || child === running)) problems.push(`The server ended with ${signal || `code ${code}`}`); });
    const from = log.length;
    let timer;
    try {
      melo.base = await new Promise((accept, reject) => {
        const fail = reason => reject(new Error(`${reason}\n${log.slice(from).slice(-2000)}`));
        timer = setTimeout(() => fail('Melo did not start in time'), START_TIMEOUT);
        const stopped = () => fail(signal.reason?.message || 'The start was stopped');
        if (signal?.aborted) stopped(); else signal?.addEventListener('abort', stopped, { once: true });
        const read = chunk => {
          log += chunk;
          const address = log.slice(from).match(/listening at (http:\/\/[^\s]+)/);
          if (address) accept(address[1]);
        };
        running.stdout.on('data', read); running.stderr.on('data', read);
        running.once('error', error => fail(error.message));
        running.once('exit', code => fail(`Melo exited during startup (${code})`));
      });
      melo.token = await readLocalApiToken(join(home, 'desktop/local-api-token'));
    } catch (error) { await stop(); throw error; }
    finally { clearTimeout(timer); }
  }
  async function stop() {
    const running = child, done = closed;
    child = null;
    // Another caller is stopping it; the data directory is free only after that.
    if (!running) return done;
    const timer = setTimeout(() => running.kill('SIGKILL'), STOP_TIMEOUT);
    running.kill('SIGTERM');
    await done;
    clearTimeout(timer);
  }
  async function request(method, path, body) {
    const response = await fetch(melo.base + path, { method, headers: { 'content-type': 'application/json', [LOCAL_API_TOKEN_HEADER]: melo.token }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 500)}`);
    return JSON.parse(text);
  }

  const melo = {
    home, base: '', stop,
    /** Sent with every request, as the desktop app does. MELO_LOCAL_API_AUTH=required in `env` makes the server insist on it. */
    token: '',
    /** Every end of the server other than a clean stop that the journey asked for. */
    problems,
    log: () => log,
    pid: () => child?.pid,
    get: path => request('GET', path),
    post: (path, body = {}) => request('POST', path, body),
    bootstrap: () => request('GET', '/api/bootstrap'),
    /** What a crash or a forced kill leaves behind. `restart` goes on from there. */
    async kill() { killed = child; child = null; killed.kill('SIGKILL'); await closed; },
    /** The same data directory in a new process. The port changes, so open pages go stale. */
    async restart() { await stop(); await start(); },
    /** Shows a chat on the desktop, a new one by default. A restart opens the home page, so journeys show their chat again. */
    async openChat(id) {
      id ??= (await melo.post('/api/chats', { projectId: null, mode: 'chat' })).activeChat.id;
      await melo.post('/api/settings', { activeMode: 'chat', activeView: 'chat', selectedChatId: id });
      return id;
    },
    async dispose() { disposed = true; try { await stop(); } finally { await rm(home, { recursive: true, force: true, maxRetries: 5 }); } },
  };
  try { await start(); } catch (error) { await rm(home, { recursive: true, force: true, maxRetries: 5 }); throw error; }
  return melo;
}
