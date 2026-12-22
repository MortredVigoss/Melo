import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { journey, runJourney, timeLeft } from './journey.js';
import { readModelRequest } from './modelFixture.js';

const entry = 'src/server.js';

for (const protocol of ['responses', 'chat-completions']) {
  test(`a chat turn reaches the model and survives a restart (${protocol})`, { timeout: 60_000 }, journey({
    entry, protocol, model: { reply: request => `Echo: ${request.userText}` },
  }, async ({ melo, model }) => {
    const chatId = await melo.openChat();
    await melo.post('/api/chat/send', { chatId, mode: 'chat', content: 'Tell me a short story' });
    assert.equal(model.turns().length, 1);
    assert.equal(model.turns()[0].protocol, protocol);
    await melo.restart();
    await melo.openChat(chatId);
    const messages = (await melo.bootstrap()).activeChat.messages;
    assert.deepEqual(messages.map(message => message.role), ['user', 'assistant']);
    assert.match(messages[1].content, /^Echo: Tell me a short story/);
  }));

  test(`a tool call runs in the product and its result goes back to the model (${protocol})`, { timeout: 60_000 }, journey({
    entry, protocol, model: {
      reply: request => request.toolResults.length ? 'Nothing found.'
        : { toolCalls: [{ name: 'search_history', arguments: { query: 'moon', limit: null, after: null, chatId: null, scope: null } }] },
    },
  }, async ({ melo, model }) => {
    const chatId = await melo.openChat();
    await melo.post('/api/chat/send', { chatId, mode: 'chat', content: 'Search our earlier conversations for the moon' });
    const last = model.turns().at(-1);
    assert.equal(last.toolResults.length, 1);
    assert.equal(JSON.parse(last.toolResults[0].output).ok, true);
  }));
}

test('a journey without a connection does not find a login of this machine', { timeout: 60_000 }, journey({
  entry, connected: false,
}, async ({ melo }) => {
  const { authMode, hasCredentials } = (await melo.bootstrap()).settings.config;
  assert.deepEqual({ authMode, hasCredentials }, { authMode: 'codex', hasCredentials: false });
}));

test('a restart with a reply still streaming is a normal stop', { timeout: 60_000 }, journey({
  entry, model: { reply: () => ({ stream: ['Once upon', new Promise(() => {})] }) },
}, async ({ melo, model }) => {
  const chatId = await melo.openChat();
  const sending = melo.post('/api/chat/send', { chatId, mode: 'chat', content: 'Tell me a short story' }).catch(() => {});
  while (!model.turns().length) await new Promise(done => setTimeout(done, 20));
  await melo.restart();
  await sending;
}));

test('a request that is not a chat turn does not count as one, and hosted tools are listed', () => {
  const hosted = [{ type: 'web_search' }, { type: 'image_generation' }];
  const request = readModelRequest('/v1/responses', { instructions: 'Summarize this.', input: 'text', tools: hosted });
  assert.equal(request.kind, 'other');
  assert.deepEqual(request.tools, ['web_search', 'image_generation']);
});

// No step below asserts anything; the journey itself has to notice.
const send = async ({ melo }) => {
  const chatId = await melo.openChat();
  await melo.post('/api/chat/send', { chatId, mode: 'chat', content: 'Hello there' }).catch(() => {});
};
const stuck = new AbortController();
for (const [name, options, run, message, cause] of [
  ['provider error', { model: { reply: () => null } }, send, /the model fixture understood every request/, /Model fixture: A fixture reply is/],
  ['server crash', {}, async ({ melo }) => { process.kill(melo.pid(), 'SIGKILL'); await melo.bootstrap().catch(() => {}); }, /the server ran until/, /The server ended with SIGKILL/],
  ['stuck step', { signal: stuck.signal, model: { reply: () => { stuck.abort(new Error('The test timed out')); return new Promise(() => {}); } } }, send, /timed out/, /timed out/],
]) {
  test(`a journey fails on a ${name}, cleans up and keeps the evidence`, { timeout: 60_000 }, async () => {
    const evidence = await mkdtemp(join(tmpdir(), 'melo-e2e-evidence-'));
    let home;
    try {
      await assert.rejects(runJourney(name, { entry, evidence, ...options }, async context => {
        home = context.melo.home;
        await run(context);
      }), message);
      const saved = file => readFile(join(evidence, name.replaceAll(' ', '-'), file), 'utf8');
      assert.match(await saved('error.txt'), cause);
      assert.match(await saved('server.log'), /listening at/);
      assert.ok(Array.isArray(JSON.parse(await saved('model-requests.json'))));
      await assert.rejects(access(home), { code: 'ENOENT' });
    } finally { await rm(evidence, { recursive: true, force: true }); }
  });
}

test('a journey stopped in the middle of a restart leaves no server behind', { timeout: 60_000 }, async () => {
  const evidence = await mkdtemp(join(tmpdir(), 'melo-e2e-evidence-')), stopped = new AbortController();
  let melo, restart;
  try {
    await assert.rejects(runJourney('restart', { entry, evidence, signal: stopped.signal }, async context => {
      melo = context.melo;
      restart = melo.restart();
      stopped.abort(new Error('The test timed out'));
      await restart;
    }), /timed out/);
    // Which one it is depends on whether the old server was already gone.
    await assert.rejects(restart, /already disposed|exited during startup/);
    assert.equal(melo.pid(), undefined);
    await assert.rejects(access(melo.home), { code: 'ENOENT' });
  } finally { await rm(evidence, { recursive: true, force: true }); }
});

test('a journey stops itself before the time limit of its file', { timeout: 60_000 }, async () => {
  for (const none of [[], ['--test-timeout=0'], ['--test-timeout=Infinity']]) assert.equal(timeLeft(none, 5), null);
  assert.equal(timeLeft(['--test-timeout', '120000'], 30_000), 70_000);
  assert.equal(timeLeft(['--test-timeout=120000'], 30_000), 70_000);
  assert.equal(timeLeft(['--test-timeout=120000'], 110_000), 0);
  const evidence = await mkdtemp(join(tmpdir(), 'melo-e2e-evidence-'));
  const script = `import { runJourney } from ${JSON.stringify(new URL('./journey.js', import.meta.url).href)};
    let home;
    await runJourney('hung', { entry: ${JSON.stringify(entry)}, evidence: ${JSON.stringify(evidence)} }, ({ melo }) => { home = melo.home; return new Promise(() => {}); })
      .catch(error => console.log(JSON.stringify({ home, message: error.message })));`;
  try {
    const { stdout } = await promisify(execFile)(process.execPath, ['--test-timeout=10000', '--input-type=module', '--eval', script], { timeout: 40_000 });
    const { home, message } = JSON.parse(stdout);
    assert.match(message, /time limit of its test file/);
    assert.match(await readFile(join(evidence, 'hung/error.txt'), 'utf8'), /time limit of its test file/);
    await assert.rejects(access(home), { code: 'ENOENT' });
  } finally { await rm(evidence, { recursive: true, force: true }); }
});

test('a server that hangs while it starts is stopped with the journey', { timeout: 60_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'melo-e2e-hung-')), stopped = new AbortController();
  const hung = join(directory, 'server.mjs'), started = join(directory, 'pid');
  await writeFile(hung, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(started)}, String(process.pid)); setInterval(() => {}, 1000);`);
  try {
    const running = assert.rejects(runJourney('hung start', { entry: hung, evidence: directory, signal: stopped.signal }, async () => {}), /timed out/);
    let pid;
    while (!pid) { await new Promise(done => setTimeout(done, 20)); pid = Number(await readFile(started, 'utf8').catch(() => 0)); }
    stopped.abort(new Error('The test timed out'));
    await running;
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.match(await readFile(join(directory, 'hung-start/error.txt'), 'utf8'), /timed out/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
