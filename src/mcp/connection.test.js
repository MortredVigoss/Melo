// What a connection does when it is interrupted: real local servers over HTTP and stdio, counted on their side.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { checkMcpConnections, connectMcpServer, disconnectMcpServer, getActiveMcpServers, mcpConnectionStates } from './manager.js';
import { ChatConnections, McpConnection } from './connection.js';
import { getMcpTool } from '../tools/mcpRegistry.js';

const eventually = async (read, message) => { for (let n = 0; n < 300; n++) { if (await read()) return; await wait(10); } assert.fail(message || 'condition did not become true'); };
const text = value => ({ content: [{ type: 'text', text: value }] });
const status = id => mcpConnectionStates()[id]?.status;

/** An HTTP server with sessions. `act(name)` decides what one call does: an answer, 'cut' or 'late'. */
async function httpServer(t, id, act = () => 'ok') {
  const seen = { calls: [], sessions: 0 };
  let valid = new Set(), port = 0, server;
  const listen = async () => {
    server = createServer(async (request, response) => {
      if (request.method !== 'POST') return response.writeHead(405).end();
      let body = ''; for await (const chunk of request) body += chunk;
      const message = JSON.parse(body);
      const answer = result => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
      if (message.method === 'server/discover') return response.writeHead(400).end();
      if (message.method === 'initialize') {
        const session = `s${++seen.sessions}`; valid.add(session); response.setHeader('mcp-session-id', session);
        return answer({ protocolVersion: '2025-11-25', serverInfo: { name: 'fixture', version: '1' }, capabilities: { tools: {} } });
      }
      if (!valid.has(request.headers['mcp-session-id'])) return response.writeHead(404).end();
      if (message.id === undefined) return response.writeHead(202).end();
      if (message.method === 'tools/list') return answer({ tools: [{ name: 'send', inputSchema: { type: 'object' } }, { name: 'look', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] });
      seen.calls.push(message.params.name);
      const outcome = act(message.params.name, seen.calls.length);
      if (outcome === 'cut') return request.socket.destroy();
      if (outcome === 'refuse') return response.writeHead(401).end();
      answer(text(outcome));
    });
    await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
    port = server.address().port;
  };
  const stop = async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); };
  await listen();
  t.after(async () => { disconnectMcpServer(id); if (server.listening) await stop(); });
  const result = await connectMcpServer(id, { url: `http://127.0.0.1:${port}/mcp`, cwd: null });
  assert.equal(result.connected, true, result.error);
  return { seen, stop, start: listen, forget: () => { valid = new Set(); }, tool: name => getMcpTool(`mcp:${id}:${name}`) };
}

test('a write whose answer is lost is reported as unconfirmed and sent once; the same tool then works again', async t => {
  let cut = true;
  const server = await httpServer(t, 'net-cut', () => cut ? 'cut' : 'sent');
  const send = server.tool('send');
  const lost = await send.run({}, {});
  assert.equal(lost.ok, false);
  assert.equal(lost.error, 'OPERATION_UNCERTAIN');
  assert.notEqual(lost.meta?.executionStarted, false, 'it may have been carried out');
  assert.match(lost.output, /Do not send it again/);
  assert.deepEqual(server.seen.calls, ['send']);
  cut = false;
  assert.equal((await send.run({}, {})).output, 'sent', 'the handle the turn already holds goes on after the reconnect');
  assert.equal(status('net-cut'), 'connected');
});

test('a read whose answer is lost is read again once', async t => {
  const server = await httpServer(t, 'net-read', (_name, count) => count === 1 ? 'cut' : 'seen');
  assert.equal((await server.tool('look').run({}, {})).output, 'seen');
  assert.deepEqual(server.seen.calls, ['look', 'look']);
});

test('a call the server refuses ran nothing, and is not repeated', async t => {
  const server = await httpServer(t, 'net-refuse', () => 'refuse');
  const refused = await server.tool('send').run({}, {});
  assert.equal(refused.error, 'MCP_NOT_REACHED');
  assert.equal(refused.meta.executionStarted, false);
  assert.deepEqual(server.seen.calls, ['send']);
});

test('a forgotten session is opened again and the call that found out is carried out once', async t => {
  const server = await httpServer(t, 'net-session', () => 'sent');
  server.forget();
  assert.equal((await server.tool('send').run({}, {})).output, 'sent');
  assert.deepEqual(server.seen.calls, ['send']);
  assert.equal(server.seen.sessions, 2);
});

test('a server that is gone is shown as such, runs nothing, and is found again when it returns', async t => {
  const server = await httpServer(t, 'net-gone', () => 'sent');
  const send = server.tool('send');
  await server.stop();
  await wait(50); // the closed socket is noticed before the next call, as it is in use
  const missed = await send.run({}, {});
  assert.equal(missed.error, 'MCP_NOT_REACHED');
  assert.equal(missed.meta.executionStarted, false);
  assert.equal(status('net-gone'), 'unavailable');
  assert.equal(getActiveMcpServers().includes('net-gone'), false);
  await server.start();
  assert.equal((await send.run({}, {})).output, 'sent');
  assert.equal(status('net-gone'), 'connected');
  assert.deepEqual(server.seen.calls, ['send']);
});

async function stdioServer(t, id, { onCall, onList = '' }) {
  const dir = await mkdtemp(join(tmpdir(), 'melo-mcp-line-'));
  t.after(async () => { disconnectMcpServer(id); await rm(dir, { recursive: true, force: true }); });
  await writeFile(join(dir, 'server.mjs'), `import { createInterface } from 'node:readline'; import { appendFileSync } from 'node:fs';
    appendFileSync('starts', 'x');
    createInterface({ input: process.stdin }).on('line', line => { const q = JSON.parse(line); if (q.id === undefined) return;
      const answer = result => console.log(JSON.stringify({ jsonrpc: '2.0', id: q.id, result }));
      if (q.method === 'initialize') answer({ protocolVersion: '2025-11-25', serverInfo: { name: 'fixture', version: '1' }, capabilities: { tools: {} } });
      if (q.method === 'tools/list') { answer({ tools: [{ name: 'work', inputSchema: { type: 'object' } }] }); ${onList} }
      if (q.method === 'tools/call') { ${onCall} } });`);
  const starts = async () => (await readFile(join(dir, 'starts'), 'utf8')).length;
  return { starts, connect: config => connectMcpServer(id, { command: process.execPath, args: ['server.mjs'], cwd: dir, ...config }), tool: () => getMcpTool(`mcp:${id}:work`) };
}

test('a local server that stops is started again once and keeps its tools', async t => {
  const id = 'line-restart';
  const server = await stdioServer(t, id, { onCall: `answer(${JSON.stringify(text('done'))}); setTimeout(() => process.exit(0), 20);` });
  assert.equal((await server.connect()).connected, true);
  const work = server.tool();
  assert.equal((await work.run({}, {})).output, 'done');
  await eventually(async () => await server.starts() === 2 && status(id) === 'connected', 'it comes back by itself');
  assert.equal(server.tool(), work, 'an unchanged tool keeps its object');
  disconnectMcpServer(id);
  await wait(100);
  assert.equal(await server.starts(), 2, 'one the user switched off stays off');
  assert.equal(status(id), 'disconnected');
  assert.equal((await work.run({}, {})).error, 'MCP_TOOL_UNAVAILABLE');
});

test('a server that keeps stopping right after its start is not started over and over', async t => {
  const id = 'line-loop';
  const server = await stdioServer(t, id, { onCall: '', onList: 'setTimeout(() => process.exit(1), 150);' });
  assert.equal((await server.connect()).connected, true);
  await eventually(() => status(id) === 'unavailable');
  await wait(400);
  assert.equal(await server.starts(), 1);
});

test('a server that loses calls half way is not given the same change twice', async t => {
  const id = 'line-crash';
  const server = await stdioServer(t, id, { onCall: "appendFileSync('effects', 'x'); process.exit(1);" });
  assert.equal((await server.connect()).connected, true);
  assert.equal((await server.tool().run({}, {})).error, 'OPERATION_UNCERTAIN');
  assert.equal(await server.starts(), 1);
});

test('with sessions per chat every chat keeps its own state on the server', async t => {
  const id = 'line-chats';
  const server = await stdioServer(t, id, { onCall: "globalThis.count = (globalThis.count || 0) + 1; answer({ content: [{ type: 'text', text: process.pid + ':' + globalThis.count }] });" });
  assert.equal((await server.connect({ sessions: 'chat' })).connected, true);
  const call = async chatId => (await server.tool().run({}, { chatId })).output.split(':');
  const [a, b] = await Promise.all([call('a'), call('b')]);
  const again = await call('a');
  assert.notEqual(a[0], b[0]);
  assert.deepEqual(again, [a[0], '2']);
});

test('one shared program serves every chat separately, is started again when it stops, and ends with the server', async t => {
  const id = 'line-shared', dir = await mkdtemp(join(tmpdir(), 'melo-mcp-shared-'));
  t.after(async () => { disconnectMcpServer(id); await rm(dir, { recursive: true, force: true }); });
  await writeFile(join(dir, 'host.mjs'), `import { serveSessions } from ${JSON.stringify(new URL('./sessionHost.js', import.meta.url).href)};
    serveSessions(async transport => { let count = 0;
      transport.onmessage = q => { if (q.id === undefined) return; const answer = result => transport.send({ jsonrpc: '2.0', id: q.id, result });
        if (q.method === 'initialize') answer({ protocolVersion: '2025-11-25', serverInfo: { name: 'shared', version: '1' }, capabilities: { tools: {} } });
        if (q.method === 'tools/list') answer({ tools: [{ name: 'work', inputSchema: { type: 'object' } }] });
        if (q.method === 'tools/call') { answer({ content: [{ type: 'text', text: process.pid + ':' + ++count }] }); if (q.params.arguments.stop) setTimeout(() => process.exit(1), 20); } };
      return () => {}; });`);
  const connection = await connectMcpServer(id, { command: process.execPath, args: ['host.mjs'], cwd: dir, sharedHost: true, sessions: 'chat' });
  assert.equal(connection.connected, true, connection.error);
  const call = async (chatId, args = {}) => (await getMcpTool(`mcp:${id}:work`).run(args, { chatId })).output.split(':');
  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const [a, b] = await Promise.all([call('a'), call('b')]);
  assert.equal(a[0], b[0], 'one program');
  assert.deepEqual([a[1], b[1], (await call('a'))[1]], ['1', '1', '2'], 'separate sessions');
  await call('a', { stop: true });
  await eventually(() => !alive(Number(a[0])));
  const [pid, count] = await call('b');
  assert.notEqual(pid, b[0]);
  assert.equal(count, '1');
  disconnectMcpServer(id);
  await eventually(() => !alive(Number(pid)), 'switching the server off ends its program');
});

test('chat connections: the least recently used idle one makes room, a busy one stays', async () => {
  const owner = new AbortController(), ended = [];
  const create = name => signal => { signal.addEventListener('abort', () => ended.push(name)); return new McpConnection({ signal, open: async () => { throw new Error('unused'); } }); };
  let next = 0;
  const chats = new ChatConnections(signal => create(++next)(signal), owner.signal, { limit: 2 });
  const first = chats.for('one'); first.busy = 1;
  chats.for('two'); chats.for('three');
  assert.deepEqual(ended, [2], 'the first is in use');
  assert.equal(chats.for('one'), first);
  owner.abort();
  assert.equal(chats.size, 0);
});

test('a quiet HTTP server is asked before it is called connected', async t => {
  const server = await httpServer(t, 'net-quiet');
  t.mock.method(Date, 'now', (now => () => now() + 40_000)(Date.now.bind(Date)));
  await server.stop();
  await checkMcpConnections({ patience: 5000 });
  assert.equal(status('net-quiet'), 'unavailable');
});
