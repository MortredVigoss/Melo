// The server ends while the native runtime computes an embedding, in the worker
// of the knowledge index or in the one of the memory repair: on a stop signal, or
// on an error that nothing caught. Ending the thread or the process at that
// moment aborts the process (SIGABRT).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { writeSlowEmbeddingModel } from '../testSupport/slowEmbeddingModel.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const words = count => Array(count).fill('word').join(' ');
// Preloaded into the server: this signal raises an error that nothing catches.
const CRASH = 'SIGUSR2';
const crashOnSignal = `data:text/javascript,${encodeURIComponent(`
  import { isMainThread } from 'node:worker_threads';
  if (isMainThread) process.on('${CRASH}', () => { throw new Error('uncaught in the test'); });
`)}`;
const pause = ms => new Promise(done => setTimeout(done, ms));

async function until(check, what) {
  for (const deadline = Date.now() + 20_000; Date.now() < deadline; await pause(20)) if (check()) return;
  throw new Error(`Timed out: ${what}`);
}

// Rows of one database of the home, or none while it does not exist yet.
function rows(home, file, sql) {
  const path = join(home, 'desktop', file);
  if (!existsSync(path)) return [];
  const db = new DatabaseSync(path, { readOnly: true });
  try { db.exec('PRAGMA busy_timeout=2000'); return db.prepare(sql).all(); }
  catch (error) { if (/no such table/.test(error.message)) return []; throw error; }
  finally { db.close(); }
}

async function setup(t, state) {
  const home = await mkdtemp(join(tmpdir(), 'melo-exit-embedding-'));
  const model = join(home, 'model');
  await writeSlowEmbeddingModel(model);
  await mkdir(join(home, 'desktop'));
  if (state) await writeFile(join(home, 'desktop/state.json'), JSON.stringify(state));
  let running = null;
  t.after(async () => {
    if (running?.exitCode === null && running.signalCode === null) { running.kill('SIGKILL'); await once(running, 'close'); }
    await rm(home, { recursive: true, force: true });
  });
  return {
    home,
    async start({ embeddings = true } = {}) {
      const child = running = spawn(process.execPath, ['--import', crashOnSignal, 'src/server.js', '--host', '127.0.0.1', '--port', '0'], {
        cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, MELO_HOME: home, MELO_TEST_MODE: '1', MELO_DREAMING_ENABLED: '0', MELO_EMBED_MODEL_DIR: embeddings ? model : join(home, 'none') },
      });
      const ended = once(child, 'close');
      let log = '';
      const base = await new Promise((accept, reject) => {
        const read = chunk => { log += chunk; const address = log.match(/listening at (http:\/\/[^\s]+)/); if (address) accept(address[1]); };
        child.stdout.on('data', read); child.stderr.on('data', read);
        child.once('exit', () => reject(new Error(log.slice(-2000))));
      });
      return {
        async request(path, body) {
          const response = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
          assert.equal(response.status, 200, await response.clone().text());
          return response.json();
        },
        async end(by = 'SIGTERM') {
          const from = Date.now();
          child.kill(by);
          const [code, signal] = await ended;
          return { code, signal, ms: Date.now() - from, log };
        },
      };
    },
  };
}

function assertDatabasesIntact(home) {
  for (const file of ['store.sqlite', 'memory-repair.sqlite']) {
    for (const row of rows(home, file, 'PRAGMA integrity_check')) assert.equal(row.integrity_check, 'ok', file);
  }
}

const at = '2026-01-01T00:00:00.000Z';
const vectors = home => rows(home, 'store.sqlite', 'SELECT 1 FROM knowledge_chunks WHERE vector IS NOT NULL').length;

// The index embeds notes in batches of 16, ordered by id. Once the short ones
// have their vectors, the model is loaded and busy with the long ones.
async function startWithNotes(t, { long, length }) {
  const note = (id, content) => ({ id, title: id, kind: 'note', content, createdAt: at });
  const { home, start } = await setup(t, { artifacts: [
    ...Array.from({ length: 16 }, (_, index) => note(`a-${index}`, words(2))),
    ...Array.from({ length: long }, (_, index) => note(`b-${index}`, words(length))),
  ] });
  const server = await start();
  await until(() => vectors(home) === 16, 'the vectors of the first batch');
  await pause(200);
  await server.request('/api/artifacts', { title: 'Saved just before the stop', content: 'x' });
  return { home, start, server, notes: 16 + long + 1 };
}

const endings = [
  { name: 'a stop', by: 'SIGTERM', exitCode: 0, reported: /^/ },
  { name: 'an uncaught error', by: CRASH, exitCode: 1, reported: /uncaughtException: Error: uncaught in the test/ },
];
for (const { name, by, exitCode, reported } of endings) {
  test(`${name} during a knowledge embedding ends with code ${exitCode} and keeps what was saved`, { timeout: 60_000 }, async t => {
    // All long notes together take longer than the exit may: the waiting ones must be dropped.
    const { home, start, server, notes } = await startWithNotes(t, { long: 30, length: 25 });
    const { code, signal, log } = await server.end(by);
    assert.deepEqual({ code, signal }, { code: exitCode, signal: null }, log.slice(-1500));
    assert.match(log, reported);
    assert.ok(vectors(home) < 46, 'the end came during the computation');
    assertDatabasesIntact(home);
    const again = await start({ embeddings: false });
    assert.equal((await again.request('/api/bootstrap')).artifacts.length, notes);
    assert.equal((await again.end()).code, 0);
  });

  test(`${name} during a memory repair ends with code ${exitCode} and keeps the finished vectors`, { timeout: 60_000 }, async t => {
    const { home, start } = await setup(t, { chats: [{ id: 'chat', title: 'Chat', createdAt: at, updatedAt: at, messages: [],
      sessionMemory: ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'].map(name => ({ fact: `${name} ${words(24)}`, category: 'preference', extractedAt: at })) }] });
    const memories = () => rows(home, 'store.sqlite', 'SELECT id FROM memories').length;
    const first = await start({ embeddings: false });
    await until(() => memories() >= 8, 'the memories in the index');
    assert.equal((await first.end()).code, 0);

    const server = await start();
    const staged = () => rows(home, 'memory-repair.sqlite', 'SELECT id FROM staged').length;
    await until(() => staged() >= 1, 'the first repaired memory');
    await pause(200);
    const { code, signal, log } = await server.end(by);
    assert.deepEqual({ code, signal }, { code: exitCode, signal: null }, log.slice(-1500));
    assert.match(log, reported);
    assertDatabasesIntact(home);
    assert.ok(memories() >= 8);
    assert.ok(staged() >= 1 && staged() < memories(), 'the end came during the repair, and its result so far is kept');
    assert.notEqual(JSON.parse(rows(home, 'memory-repair.sqlite', 'SELECT data FROM job')[0].data).status, 'failed');
  });

  test(`a computation that does not end cannot hold the exit after ${name}`, { timeout: 60_000 }, async t => {
    const { home, start, server, notes } = await startWithNotes(t, { long: 1, length: 150 });
    const { signal, ms, log } = await server.end(by);
    // SIGKILL is the only way out that does not raise the native exception.
    assert.equal(signal, 'SIGKILL');
    assert.match(log, reported);
    assert.ok(ms < 6000, `the desktop app waits 6 s, the server took ${ms} ms`);
    assertDatabasesIntact(home);
    const again = await start({ embeddings: false });
    assert.equal((await again.request('/api/bootstrap')).artifacts.length, notes);
    assert.equal((await again.end()).code, 0);
  });
}
