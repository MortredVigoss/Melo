// How long a call may take and what is known when a server cannot be reached: real local servers and programs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { connectMcpServer, disconnectMcpServer, mcpConnectionStates, setMcpCallTime } from './manager.js';
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { CALL_SECONDS, callSeconds, LONGEST_CALL } from './callTime.js';
import { connectionProblem } from './connectionProblem.js';
import { SILENCE_MS } from './serverFetch.js';
import { getMcpTool } from '../tools/mcpRegistry.js';
import { executeTool } from '../tools/executor.js';
import { createRequestContext } from '../runtime/requestContext.js';

/** `call({ open, progress, answer })` plays one tool call, whose stream opens with the first of them; `status` answers every request with an HTTP error instead. */
async function service(t, id, { call, status, body = '{}' } = {}) {
  const calls = [];
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') return response.writeHead(405).end();
    let raw = ''; for await (const chunk of request) raw += chunk;
    if (status) return response.writeHead(status, { 'content-type': 'application/json' }).end(body);
    const message = JSON.parse(raw);
    const answer = result => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
    if (message.method === 'server/discover') return response.writeHead(400).end();
    if (message.method === 'initialize') return answer({ protocolVersion: '2025-11-25', serverInfo: { name: 'fixture', version: '1' }, capabilities: { tools: {} } });
    if (message.method === 'tools/list') return answer({ tools: [{ name: 'render', inputSchema: { type: 'object' } }] });
    if (message.method !== 'tools/call') return response.writeHead(202).end();
    calls.push(message.params);
    const open = () => { if (!response.headersSent) { response.writeHead(200, { 'content-type': 'text/event-stream' }); response.flushHeaders(); } };
    const event = value => open() || response.write(`data: ${JSON.stringify({ jsonrpc: '2.0', ...value })}\n\n`);
    await call({ open, progress: progress => event({ method: 'notifications/progress', params: { progressToken: message.params._meta?.progressToken, progress } }),
      answer: text => { event({ id: message.id, result: { content: [{ type: 'text', text }] } }); response.end(); } });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { disconnectMcpServer(id); server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, calls };
}
// Through the executor, whose own limit applies as well. The approval is not what is tested here.
const run = id => executeTool({ ...getMcpTool(`mcp:${id}:render`), requiresPermission: false }, {}, { chatId: 'fixture', requestContext: { ...createRequestContext({ home: process.env.MELO_HOME, chatId: 'fixture' }), capabilityScope: { agentId: 'main', legacy: true } } });
/** An address nothing listens on. */
async function freeAddress() {
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const { port } = server.address(); await new Promise(done => server.close(done));
  return `http://127.0.0.1:${port}/mcp`;
}
const problem = id => mcpConnectionStates()[id].problem;

test('a tool that reports its progress may take longer than the limit; one that stays silent may not', { timeout: 60_000 }, async t => {
  const slow = await service(t, 'slow-tool', { call: async ({ progress, answer }) => {
    for (let step = 1; step <= 4; step++) { await wait(2000); progress(step); }
    answer('rendered');
  } });
  assert.equal((await connectMcpServer('slow-tool', { url: slow.url, timeoutSeconds: 5 })).connected, true);
  const started = Date.now(), result = await run('slow-tool');
  assert.equal(result.ok, true, result.output);
  assert.match(result.output, /rendered/);
  assert.ok(Date.now() - started > 7000, 'it took longer than its 5 seconds');

  const silent = await service(t, 'silent-tool', { call: () => new Promise(() => {}) });
  await connectMcpServer('silent-tool', { url: silent.url, timeoutSeconds: 5 });
  const lost = await run('silent-tool');
  assert.equal(lost.ok, false);
  assert.equal(lost.error, 'OPERATION_UNCERTAIN', 'it may have been carried out all the same');
  assert.match(lost.output, /the user can allow more/);
  assert.equal(silent.calls.length, 1, 'and it is not sent again');
});

test('the network does not end a silent call before the time the user allowed', { timeout: 60_000 }, async t => {
  // Node's limit on silence, 300 seconds, brought down to half a second: only a connection with a limit of its own outlives it.
  const usual = getGlobalDispatcher(); t.after(() => setGlobalDispatcher(usual));
  setGlobalDispatcher(new Agent({ headersTimeout: 500, bodyTimeout: 500 }));
  const late = await service(t, 'late-answer', { call: async ({ answer }) => { await wait(3000); answer('late'); } });
  await assert.rejects(fetch(late.url, { method: 'POST', body: JSON.stringify({ id: 1, method: 'tools/call', params: {} }) }), 'the shorter limit is in force');
  const quiet = await service(t, 'quiet-stream', { call: async ({ open, answer }) => { open(); await wait(3000); answer('after the silence'); } });
  // With a key of the user's own, and by way of the sign-in: the two ways a request leaves.
  await Promise.all([connectMcpServer('late-answer', { url: late.url, headers: { Authorization: 'Bearer x' }, timeoutSeconds: 1800 }), connectMcpServer('quiet-stream', { url: quiet.url, timeoutSeconds: 1800 })]);
  const [first, second] = await Promise.all([run('late-answer'), run('quiet-stream')]);
  assert.match(first.output, /late/); assert.match(second.output, /after the silence/);
  assert.ok(first.ok && second.ok);
  assert.ok(SILENCE_MS > LONGEST_CALL * 1000, 'the longest call that can be set ends by its own limit');
});

test('the general limit of a tool does not cut an MCP call short, and a new time counts without connecting again', async t => {

  const server = await service(t, 'timed', { call: ({ answer }) => answer('ok') });
  await connectMcpServer('timed', { url: server.url });
  const tool = getMcpTool('mcp:timed:render');
  assert.equal(tool.timeout, Infinity);
  assert.equal(callSeconds({}), CALL_SECONDS);
  assert.ok(CALL_SECONDS > 60);
  setMcpCallTime('timed', 1800);
  await connectMcpServer('timed', { url: server.url, timeoutSeconds: 1800 }, { reuse: true });
  assert.equal(getMcpTool('mcp:timed:render'), tool, 'the connection and its tools stayed');

  const quick = await run('timed'); assert.equal(quick.ok, true, quick.output);
});

test('a server that cannot be used says why, without what it was given', async t => {
  const token = 'fixture-token-0123456789';
  const refused = await service(t, 'refused', { status: 403, body: JSON.stringify({ error: `bad key ${token}` }) });
  const result = await connectMcpServer('refused', { url: refused.url, headers: { Authorization: `Bearer ${token}` } });
  assert.equal(result.connected, false);
  assert.deepEqual([result.problem.kind, result.problem.status], ['refused', 403]);
  assert.deepEqual(problem('refused'), result.problem);
  assert.equal(JSON.stringify([result, mcpConnectionStates()]).includes(token), false);

  const page = await service(t, 'page', { status: 404 });
  await connectMcpServer('page', { url: page.url, headers: { Authorization: 'Bearer x' } });
  assert.equal(problem('page').kind, 'no-service');

  await connectMcpServer('gone', { url: await freeAddress(), headers: { Authorization: 'Bearer x' } });
  assert.equal(problem('gone').kind, 'not-running');

  await connectMcpServer('missing', { command: 'melo-no-such-program' });
  assert.equal(problem('missing').kind, 'no-program');

  // What a program printed before it stopped is the best explanation there is.
  await connectMcpServer('stops', { command: process.execPath, args: ['-e', 'console.error("line one\\nSERVICE_KEY " + process.env.SERVICE_KEY + " is not valid"); process.exit(1)'], env: { SERVICE_KEY: token } });
  assert.equal(problem('stops').kind, 'stopped');
  assert.match(problem('stops').detail, /line one\nSERVICE_KEY \[redacted\] is not valid/);
  for (const id of ['gone', 'missing', 'stops']) disconnectMcpServer(id);
});

test('nothing Melo gave a server is left in its words, however it was given or printed', () => {
  const key = '-----BEGIN KEY-----\nMIIfixture0line1\nMIIfixture0line2\nMIIfixture0line3\n-----END KEY-----\n';
  const config = { command: 'npx', args: ['--api-key', 'argument-secret', '--token=joined/secret', '--header', 'Authorization: Bearer header-in-arguments', 'https://host.example/hook/addr3ss-secret?k=asked-secret'],
    env: { SHORT: 'fixture-abc', LONG: 'fixture-abc-and-the-rest', KEY: key } };
  const said = text => connectionProblem(new Error('x'), config, text).detail;
  assert.equal(said('unknown option --api-key argument-secret'), 'unknown option --api-key [redacted]');
  assert.equal(said('no joined/secret, header-in-arguments, addr3ss-secret, asked-secret at host.example'), 'no [redacted], [redacted], [redacted], [redacted] at host.example');
  assert.equal(said('bad fixture-abc-and-the-rest'), 'bad [redacted]', 'a value that begins like a shorter one');
  assert.equal(said(`read ${key}`), 'read [redacted]');
  assert.doesNotMatch(said(key.replaceAll('\n', '\r\n') + 'one\ntwo\nthree'), /MII/, 'only its last lines are shown');
  assert.equal(said(`${key.split('\n')[2]}\nstopped`), '[redacted]\nstopped', 'a single line of it');
  assert.doesNotMatch(said(`fixture-abc-and-the-rest${'.'.repeat(390)}`), /rest/, 'cut in the middle of a value');
  const remote = { url: 'https://host.example/mcp/p4th-secret/connect?key=query%20secret' };
  assert.equal(connectionProblem(new Error('connect to host.example/mcp/p4th-secret?key=query secret'), remote).detail, 'connect to host.example/mcp/[redacted]?key=[redacted]');
});

test('the reason goes away with the problem', async t => {
  const server = await service(t, 'heals', { call: ({ answer }) => answer('ok') });
  await connectMcpServer('heals', { url: await freeAddress() });
  assert.ok(problem('heals'));
  await connectMcpServer('heals', { url: server.url });
  assert.equal(problem('heals'), null);
});
