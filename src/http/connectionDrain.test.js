import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { drainConnections } from './connectionDrain.js';

const BIG = 24 * 1024 * 1024;
async function start(t, handle) {
  const server = createServer(handle), connections = drainConnections(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.closeAllConnections());
  /** One kept-alive connection. `text` grows with what arrives. */
  const client = async () => {
    const socket = connect(server.address().port, '127.0.0.1');
    const seen = { socket, text: '', bytes: 0, ended: once(socket, 'close') };
    socket.on('data', data => { seen.bytes += data.length; if (seen.text.length < 1000) seen.text += data; });
    seen.ask = path => socket.write(`GET ${path} HTTP/1.1\r\nHost: melo\r\n\r\n`);
    seen.sees = async part => { while (!seen.text.includes(part)) await once(socket, 'data'); };
    await once(socket, 'connect');
    return seen;
  };
  return { connections, client };
}

test('closing ends idle connections at once and the others after their response', { timeout: 10_000 }, async t => {
  const rest = Promise.withResolvers(), wait = Promise.withResolvers();
  const { connections, client } = await start(t, async (request, response) => {
    if (request.url === '/slow') { response.write('half'); await rest.promise; }
    if (request.url === '/save') await wait.promise;
    response.end('whole');
  });
  const [unused, idle, slow, save] = await Promise.all([client(), client(), client(), client()]);
  idle.ask('/'); await idle.sees('whole');
  slow.ask('/slow'); await slow.sees('half');
  save.ask('/save');
  await new Promise(done => setTimeout(done, 50));
  const from = performance.now(), closed = connections.close();
  await Promise.all([unused.ended, idle.ended]);
  assert.deepEqual([slow, save].map(row => row.socket.destroyed), [false, false], 'work in hand goes on');
  rest.resolve(); wait.resolve();
  await closed;
  await Promise.all([slow.ended, save.ended]);
  assert.ok(performance.now() - from < 2000, 'no connection waits for its keep-alive time');
  assert.deepEqual([slow, save].map(row => row.text.includes('whole')), [true, true]);
});

test('a response that has ended but is still on its way arrives whole', { timeout: 10_000 }, async t => {
  const { connections, client } = await start(t, (request, response) => response.end(Buffer.alloc(BIG)));
  const reader = await client();
  reader.ask('/');
  await reader.sees('\r\n\r\n');
  reader.socket.pause();
  const closed = connections.close();
  await new Promise(done => setTimeout(done, 100));
  reader.socket.resume();
  await closed; await reader.ended;
  assert.ok(reader.bytes > BIG, `${reader.bytes} of ${BIG} bytes`);
});
