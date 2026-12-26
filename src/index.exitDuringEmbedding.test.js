// The command line is stopped while the native runtime computes an embedding in
// its worker thread. Leaving through process.exit at that moment
// aborts the process (SIGABRT) after it has waited for the computation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { upsertMemory, withMemoryHome } from './memory/store.js';
import { writeSlowEmbeddingModel } from './testSupport/slowEmbeddingModel.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const words = count => Array(count).fill('word').join(' ');
const pause = ms => new Promise(done => setTimeout(done, ms));

// A home with one memory per given length, all without an embedding. The command
// takes them in this order, and the work grows with the length.
async function setup(t, lengths) {
  const home = await mkdtemp(join(tmpdir(), 'melo-cli-exit-embedding-'));
  const model = join(home, 'model');
  await writeSlowEmbeddingModel(model);
  withMemoryHome(home, () => lengths.forEach((length, index) => {
    const text = `${index} ${words(length)}`;
    upsertMemory({ id: `memory-${index}`, namespace: 'test', kind: 'session-fact', text, searchText: text });
  }));
  const query = sql => {
    const db = new DatabaseSync(join(home, 'desktop/store.sqlite'), { readOnly: true });
    try { db.exec('PRAGMA busy_timeout=2000'); return db.prepare(sql).all(); } finally { db.close(); }
  };
  const filled = () => query('SELECT 1 FROM memories WHERE embedding IS NOT NULL').length;
  let running = null;
  t.after(async () => {
    if (running?.exitCode === null && running.signalCode === null) { running.kill('SIGKILL'); await once(running, 'close'); }
    await rm(home, { recursive: true, force: true });
  });
  return {
    home, filled,
    assertIntact() { for (const row of query('PRAGMA integrity_check')) assert.equal(row.integrity_check, 'ok'); },
    // `preload` is code that runs in the main thread before the command.
    start({ preload = '', command = ['memory', 'fill-embeddings'], env = {} } = {}) {
      const module = `import{isMainThread}from'node:worker_threads';if(isMainThread){${preload}}`;
      const child = running = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(module)}`, 'src/index.js', ...command], {
        cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, MELO_HOME: home, MELO_EMBED_MODEL_DIR: model, ...env },
      });
      const result = { stdout: '', stderr: '' };
      child.stdout.on('data', chunk => { result.stdout += chunk; });
      child.stderr.on('data', chunk => { result.stderr += chunk; });
      const ended = once(child, 'close').then(([code, signal]) => Object.assign(result, { code, signal, at: Date.now() }));
      return {
        child, ended, result,
        // Once the short ones have their vectors, the model is loaded and busy with a long one.
        async computing(count) {
          for (const deadline = Date.now() + 20_000; filled() < count; await pause(20)) {
            assert.ok(child.exitCode === null && Date.now() < deadline, `the first embeddings: ${result.stdout}${result.stderr}`);
          }
          await pause(200);
        },
      };
    },
  };
}

test('Ctrl-C during an embedding ends normally, keeps the finished ones, and the next run does the rest', { timeout: 60_000 }, async t => {
  const { filled, assertIntact, start } = await setup(t, [2, 2, ...Array(5).fill(25)]);
  const run = start();
  await run.computing(2);
  run.child.kill('SIGINT');
  const { code, signal, stdout, stderr } = await run.ended;
  assert.deepEqual({ code, signal }, { code: 130, signal: null }, stderr.slice(-1500));
  assert.doesNotMatch(stdout, /finished/, 'an interrupted run does not report a finished one');
  const kept = filled();
  assert.ok(kept >= 3 && kept < 7, `the text that was being computed is saved, the waiting ones are not computed: ${kept}`);
  assertIntact();

  const again = await start().ended;
  assert.equal(again.code, 0, again.stderr.slice(-1500));
  assert.match(again.stdout, new RegExp(`pending before +${7 - kept}\\b`));
  assert.equal(filled(), 7);
});

test('a computation that does not end cannot hold the exit', { timeout: 60_000 }, async t => {
  const { filled, assertIntact, start } = await setup(t, [2, 150]);
  const run = start();
  await run.computing(1);
  const from = Date.now();
  run.child.kill('SIGINT');
  const { signal, at, stderr } = await run.ended;
  assert.equal(signal, 'SIGINT', stderr.slice(-1500));
  assert.ok(at - from < 7000, `took ${at - from} ms`);
  assert.match(stderr, /Press Ctrl-C to stop now/);
  assert.equal(filled(), 1);
  assertIntact();
});

test('a second Ctrl-C ends at once', { timeout: 60_000 }, async t => {
  const { filled, assertIntact, start } = await setup(t, [2, 150]);
  const run = start();
  await run.computing(1);
  run.child.kill('SIGINT');
  await pause(1000);
  assert.equal(run.child.exitCode, null, 'the first one waits for the running text');
  const from = Date.now();
  run.child.kill('SIGINT');
  const { signal, at, stderr } = await run.ended;
  assert.equal(signal, 'SIGINT', stderr.slice(-1500));
  assert.ok(at - from < 1000, `took ${at - from} ms`);
  assert.equal(filled(), 1);
  assertIntact();
});

test('an unexpected error during an embedding is reported and ends with code 1', { timeout: 60_000 }, async t => {
  const { filled, assertIntact, start } = await setup(t, [2, 2, ...Array(5).fill(25)]);
  const run = start({ preload: "process.on('SIGUSR2',()=>{throw new Error('unexpected')});" });
  await run.computing(2);
  run.child.kill('SIGUSR2');
  const { code, signal, stderr } = await run.ended;
  assert.deepEqual({ code, signal }, { code: 1, signal: null }, stderr.slice(-1500));
  assert.match(stderr, /uncaughtException: Error: unexpected/);
  assert.ok(filled() < 7, 'the waiting texts are not computed');
  assertIntact();
});

test('Ctrl-C while search results are ranked leaves no half-ranked result behind', { timeout: 60_000 }, async t => {
  const { home, start } = await setup(t, []);
  // The network answers the search with these results. Without a PATH there is no browser to search with.
  const results = Array.from({ length: 5 }, (_, index) => `${index + 1}. [${index} ${words(25)}](https://example.com/${index})\ntext\nexample.com\n`).join('\n');
  const network = `globalThis.fetch=async url=>{process.stderr.write('fetched '+url+'\\n');return new Response(String(url).includes('example.com')?'':${JSON.stringify(results)})};`;
  // A fetch says nothing about whether ranking has started or already finished.
  // Hold one real document vector at the boundary back to semanticRerank. The
  // worker continues with the other documents; the CLI's own SIGINT handler
  // still owns cancellation, shutdown and the exit code.
  const provider = new URL('./memory/embedProviders/BuiltinEmbedProvider.js', import.meta.url);
  const checkpoint = `
    const { BuiltinEmbedProvider } = await import(${JSON.stringify(provider.href)});
    const embed = BuiltinEmbedProvider.prototype.embed;
    let waiting = false;
    BuiltinEmbedProvider.prototype.embed = async function (text) {
      const vector = await embed.call(this, text);
      if (!waiting && vector && text.includes(${JSON.stringify(words(25))})) {
        waiting = true;
        await new Promise(done => {
          const deadline = setTimeout(done, 20000);
          process.once('SIGINT', () => { clearTimeout(deadline); done(); });
          process.stderr.write('ranking document ready\\n');
        });
      }
      return vector;
    };
  `;
  const search = { command: ['search', 'word'], env: { PATH: '' } };
  const run = start({ ...search, preload: network + checkpoint });
  for (const deadline = Date.now() + 20_000; !/^ranking document ready$/m.test(run.result.stderr); await pause(20)) {
    assert.ok(run.child.exitCode === null && Date.now() < deadline, `waiting for ranking: ${run.result.stdout}${run.result.stderr}`);
  }
  assert.match(run.result.stderr, /fetched .*example\.com/);
  assert.ok(run.child.kill('SIGINT'));
  const { code, signal, stdout, stderr } = await run.ended;
  assert.deepEqual({ code, signal }, { code: 130, signal: null }, stderr.slice(-1500));
  assert.equal(stdout, '');
  const cacheRows = () => {
    const cache = new DatabaseSync(join(home, 'desktop/search.sqlite'), { readOnly: true });
    try { return cache.prepare('SELECT COUNT(*) AS n FROM web_search_cache').get().n; } finally { cache.close(); }
  };
  assert.equal(cacheRows(), 0);

  // Without the interrupt the same input must actually be ranked and cached.
  const control = await start({ ...search, command: [...search.command, '--json'], preload: network }).ended;
  assert.equal(control.code, 0, control.stderr.slice(-1500));
  assert.equal(JSON.parse(control.stdout).meta.rerank.applied, true);
  assert.equal(cacheRows(), 1);
});
