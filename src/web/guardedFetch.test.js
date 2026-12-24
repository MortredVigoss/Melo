// Real servers on loopback. The first one stands for a public page: its
// address is allowed from the start, everything behind it is not.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { gzipSync } from 'node:zlib';
import { guardedFetch } from './guardedFetch.js';
import { startFilterProxy, parseSystemProxy } from './filterProxy.js';
import { createNetworkGuard, isAddressError, _setLookupForTests } from './networkGuard.js';

async function serve(t, handler) {
  const seen = [];
  const server = createServer((request, response) => { seen.push(request); handler(request, response); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, port: server.address().port, seen };
}
test.afterEach(() => _setLookupForTests(null));

test('every redirect is checked: a hop to a local address is never requested', async t => {
  const inside = await serve(t, (_, response) => response.end('secret'));
  const page = await serve(t, (request, response) => {
    if (request.url === '/start') response.writeHead(302, { location: '/next' }).end();
    else if (request.url === '/next') response.writeHead(307, { location: `${inside.url}/admin` }).end();
    else response.end('fine');
  });
  const guard = createNetworkGuard({ config: {}, allow: [page.url] });
  assert.equal(await (await guardedFetch(`${page.url}/ok`, { guard })).text(), 'fine');
  const error = await guardedFetch(`${page.url}/start`, { guard }).catch(failure => failure);
  assert.ok(isAddressError(error));
  assert.equal(error.url, `${inside.url}/admin`);
  assert.equal(inside.seen.length, 0);
  guard.approve(error);
  assert.equal(await (await guardedFetch(`${page.url}/start`, { guard })).text(), 'secret');
});

test('the connection goes to the address that was checked, although the name changes its answer', async t => {
  const page = await serve(t, (_, response) => response.end('checked'));
  let answers = 0;
  _setLookupForTests(async () => [{ address: answers++ ? '192.0.2.1' : '127.0.0.1', family: 4 }]);
  const guard = createNetworkGuard({ config: {}, allow: [`http://moving.test:${page.port}`] });
  assert.equal(await (await guardedFetch(`http://moving.test:${page.port}/`, { guard })).text(), 'checked');
  assert.equal(answers, 1);
  assert.equal(page.seen[0].headers.host, `moving.test:${page.port}`);
});

test('compressed pages are read, sign-ins stay with their site, and a stop ends the request', async t => {
  const other = await serve(t, (_, response) => response.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'text/html' }).end(gzipSync('页面')));
  const page = await serve(t, (request, response) => {
    if (request.url === '/slow') return;
    if (request.url === '/loop') return response.writeHead(302, { location: '/loop' }).end();
    response.writeHead(301, { location: `${other.url}/` }).end();
  });
  const guard = createNetworkGuard({ config: {}, allow: [page.url, other.url] });
  const response = await guardedFetch(page.url, { guard, headers: { Cookie: 'session=1', Authorization: 'Bearer 1' } });
  assert.equal(await response.text(), '页面');
  assert.equal(response.url, `${other.url}/`);
  assert.equal(page.seen[0].headers.cookie, 'session=1');
  assert.deepEqual([other.seen[0].headers.cookie, other.seen[0].headers.authorization], [undefined, undefined]);
  await assert.rejects(guardedFetch(`${page.url}/loop`, { guard }), /Too many redirects/);
  await assert.rejects(guardedFetch(`${page.url}/slow`, { guard, signal: AbortSignal.timeout(50) }), { name: 'TimeoutError' });
});

// What a browser does with a proxy: absolute addresses for http, CONNECT for https and sockets.
async function through(proxy, url) {
  const { port } = new URL(proxy);
  const socket = net.connect(Number(port), '127.0.0.1');
  socket.write(url.startsWith('http://') ? `GET ${url} HTTP/1.1\r\nHost: ${new URL(url).host}\r\nConnection: close\r\n\r\n` : `CONNECT ${url} HTTP/1.1\r\nHost: ${url}\r\n\r\n`);
  let text = '';
  for await (const chunk of socket) { text += chunk; if (url.startsWith('http') || !/^HTTP\/1.1 200/.test(text)) continue; if (text.includes('hello')) break; if (!text.includes('GET sent')) { text += 'GET sent'; socket.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'); } }
  socket.destroy();
  return text;
}

test('the browser proxy opens allowed addresses and refuses the others, for pages and for tunnels', async t => {
  const page = await serve(t, (_, response) => response.end('hello')), inside = await serve(t, (_, response) => response.end('secret'));
  const proxy = await startFilterProxy({ guard: createNetworkGuard({ config: {}, allow: [page.url] }), upstream: async () => ({ http: null, https: null, bypass: [] }) });
  t.after(() => proxy.close());
  assert.match(await through(proxy.url, `${page.url}/`), /200 OK[\s\S]*hello/);
  assert.match(await through(proxy.url, `127.0.0.1:${page.port}`), /200 Connection Established[\s\S]*hello/);
  assert.match(await through(proxy.url, `${inside.url}/admin`), /^HTTP\/1.1 403/);
  assert.match(await through(proxy.url, `127.0.0.1:${inside.port}`), /^HTTP\/1.1 403/);
  assert.match(await through(proxy.url, '169.254.169.254:80'), /^HTTP\/1.1 403/);
  assert.equal(inside.seen.length, 0);
  assert.deepEqual(proxy.blocked.map(entry => entry.error.code), ['LOCAL_ADDRESS', 'LOCAL_ADDRESS', 'FORBIDDEN_ADDRESS']);
});

test('public pages keep using the proxy of the system, local ones the user allowed do not', async t => {
  const asked = [];
  const system = createServer((request, response) => { asked.push(request.url); response.end('hello'); });
  system.on('connect', (request, socket) => { asked.push(request.url); socket.end('HTTP/1.1 200 OK\r\n\r\nhello'); });
  system.listen(0, '127.0.0.1');
  await once(system, 'listening');
  t.after(() => { system.closeAllConnections(); system.close(); });
  const page = await serve(t, (_, response) => response.end('hello'));
  _setLookupForTests(async () => [{ address: '93.184.215.14', family: 4 }]);
  const via = { host: '127.0.0.1', port: system.address().port };
  const proxy = await startFilterProxy({ guard: createNetworkGuard({ config: {}, allow: [page.url] }), upstream: async () => ({ http: via, https: via, bypass: ['*.direct.test'] }) });
  t.after(() => proxy.close());
  assert.match(await through(proxy.url, 'http://site.test/a'), /hello/);
  assert.match(await through(proxy.url, 'site.test:443'), /hello/);
  assert.match(await through(proxy.url, `${page.url}/`), /hello/);
  assert.deepEqual(asked, ['http://site.test/a', 'site.test:443']);
  assert.equal(page.seen.length, 1);
});

test('the macOS proxy settings are read', () => {
  const text = `<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
  }
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 0
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
}`;
  assert.deepEqual(parseSystemProxy(text), { http: { host: '127.0.0.1', port: 7890 }, https: null, bypass: ['*.local', '169.254/16'] });
  assert.deepEqual(parseSystemProxy(''), { http: null, https: null, bypass: [] });
});
