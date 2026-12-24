// A forward proxy on loopback for browsers Melo starts but cannot look into:
// the Playwright CLI, the external readers and the headless screenshot Chrome.
// All their traffic (redirects, frames, scripts, sockets) comes through here,
// and each connection goes to an address the network guard has checked.
import http from 'node:http';
import net from 'node:net';
import { execFile } from '../runtime/childProcess.js';
import { once } from 'node:events';
import { checkedLookup, createNetworkGuard } from './networkGuard.js';

const HOP_HEADERS = ['proxy-connection', 'proxy-authorization', 'connection', 'keep-alive', 'te', 'trailer', 'upgrade'];
const CONNECT_TIMEOUT_MS = 20_000;

/** `scutil --proxy` output → { http, https, bypass }. */
export function parseSystemProxy(text) {
  const value = name => new RegExp(`^\\s*${name} : (.+)$`, 'm').exec(text)?.[1].trim();
  const proxy = kind => value(`${kind}Enable`) === '1' && value(`${kind}Proxy`) ? { host: value(`${kind}Proxy`), port: Number(value(`${kind}Port`)) || 80 } : null;
  const list = /ExceptionsList : <array> \{([\s\S]*?)\}/.exec(text)?.[1] || '';
  return { http: proxy('HTTP'), https: proxy('HTTPS'), bypass: [...list.matchAll(/^\s*\d+ : (.+)$/gm)].map(match => match[1].trim()) };
}

function environmentProxy(env = process.env) {
  const proxy = name => {
    try {
      const url = new URL(env[name] || env[name.toUpperCase()]);
      if (url.protocol !== 'http:') return null;
      const auth = url.username ? 'Basic ' + Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString('base64') : null;
      return { host: url.hostname, port: Number(url.port) || 80, auth };
    } catch { return null; }
  };
  return { http: proxy('http_proxy'), https: proxy('https_proxy'), bypass: String(env.no_proxy || env.NO_PROXY || '').split(',').map(item => item.trim()).filter(Boolean) };
}

/** The proxy the browser would have used on its own; a browser accepts only one, and that is ours now. */
async function readUpstream() {
  if (process.platform !== 'darwin') return environmentProxy();
  const text = await new Promise(resolve => execFile('/usr/sbin/scutil', ['--proxy'], { timeout: 3000 }, (error, stdout) => resolve(error ? '' : stdout)));
  return parseSystemProxy(text);
}
const bypasses = (host, list) => list.some(item => {
  const name = item.toLowerCase().replace(/^\*?\./, '');
  return name === '*' || host === name || host.endsWith('.' + name);
});

/**
 * `guard`   a network guard, or a function that returns the one in force
 * `blocked` lists what was refused: { url, error }
 */
export async function startFilterProxy({ guard = createNetworkGuard(), upstream = readUpstream } = {}) {
  const current = typeof guard === 'function' ? guard : () => guard;
  const blocked = [], sockets = new Set();
  const proxies = await upstream();
  const through = (kind, target) => !target.local && proxies[kind] && !bypasses(target.host, proxies.bypass) ? proxies[kind] : null;
  const refuse = (url, error) => { blocked.push({ url, error }); if (blocked.length > 200) blocked.shift(); };
  const track = socket => { sockets.add(socket); socket.on('error', () => {}); socket.once('close', () => sockets.delete(socket)); return socket; };

  const server = http.createServer(async (request, response) => {
    response.on('error', () => {});
    let target;
    try {
      if (!/^http:\/\//i.test(request.url)) throw new Error('This proxy takes absolute http addresses only.');
      target = await current().check(request.url);
    } catch (error) {
      refuse(request.url, error);
      return response.writeHead(error.code === 'ENOTFOUND' ? 502 : 403, { 'content-type': 'text/plain', connection: 'close' }).end('Blocked by Melo.');
    }
    const url = new URL(request.url), proxy = through('http', target);
    const headers = { ...request.headers, host: url.host };
    for (const name of HOP_HEADERS) delete headers[name];
    const outgoing = http.request({
      agent: false, method: request.method, headers: { ...headers, ...(proxy?.auth ? { 'proxy-authorization': proxy.auth } : {}) },
      ...(proxy ? { host: proxy.host, port: proxy.port, path: url.href }
        : { host: target.host, port: target.port, path: url.pathname + url.search, lookup: checkedLookup(target.addresses) }),
    }, incoming => {
      const answer = { ...incoming.headers };
      for (const name of HOP_HEADERS) delete answer[name];
      response.writeHead(incoming.statusCode, answer);
      incoming.on('error', () => response.destroy());
      incoming.pipe(response);
    });
    outgoing.on('error', () => { if (response.headersSent) response.destroy(); else response.writeHead(502, { connection: 'close' }).end(); });
    response.once('close', () => outgoing.destroy());
    request.pipe(outgoing);
  });

  server.on('connect', async (request, client, head) => {
    track(client);
    // A browser names host and port here, for secure pages and for sockets.
    const url = `https://${request.url}/`;
    let target;
    try { target = await current().check(url); }
    catch (error) { refuse(url, error); return client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n'); }
    const join = (remote, early) => {
      track(remote);
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (early?.length) client.write(early);
      if (head?.length) remote.write(head);
      remote.pipe(client); client.pipe(remote);
      remote.once('close', () => client.destroy()); client.once('close', () => remote.destroy());
    };
    const failed = () => { if (!client.destroyed) client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n'); };
    const proxy = through('https', target);
    if (proxy) {
      const authority = `${target.host.includes(':') ? `[${target.host}]` : target.host}:${target.port}`;
      const tunnel = http.request({ agent: false, method: 'CONNECT', host: proxy.host, port: proxy.port, path: authority, timeout: CONNECT_TIMEOUT_MS,
        headers: { host: authority, ...(proxy.auth ? { 'proxy-authorization': proxy.auth } : {}) } });
      tunnel.once('connect', (answer, socket, early) => { if (answer.statusCode === 200) join(socket, early); else { socket.destroy(); failed(); } });
      tunnel.once('response', answer => { answer.resume(); failed(); });
      tunnel.once('timeout', () => tunnel.destroy(new Error('timeout')));
      tunnel.on('error', failed);
      client.once('close', () => tunnel.destroy());
      return tunnel.end();
    }
    const remote = net.connect({ host: target.host, port: target.port, lookup: checkedLookup(target.addresses) });
    remote.setTimeout(CONNECT_TIMEOUT_MS, () => remote.destroy());
    remote.once('error', failed);
    client.once('close', () => remote.destroy());
    remote.once('connect', () => { remote.setTimeout(0); remote.off('error', failed); join(remote); });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  // A forgotten proxy must not keep a command or a test process alive.
  server.unref();
  return {
    url: `http://127.0.0.1:${server.address().port}`, blocked,
    async close() {
      const closed = new Promise(resolve => server.close(resolve));
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections();
      await closed;
    },
  };
}
