// The Playwright CLI's browser is reached through a proxy of ours. A stand-in
// for `npx` browses the way that browser does: through the proxy it was given,
// following redirects by itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createNetworkGuard } from './networkGuard.js';

const STAND_IN = `#!${process.execPath}
const http = require('node:http'), fs = require('node:fs');
const state = __dirname + '/page.json', args = process.argv.slice(process.argv.indexOf('--raw') + 1);
const proxy = new URL(process.env.PLAYWRIGHT_MCP_PROXY_SERVER || 'http://127.0.0.1:1');
const load = url => http.get({ host: proxy.hostname, port: proxy.port, path: url, headers: { host: new URL(url).host } }, response => {
  if (response.headers.location) { response.resume(); return load(new URL(response.headers.location, url).href); }
  let body = ''; response.on('data', chunk => { body += chunk; }).on('end', () => fs.writeFileSync(state, JSON.stringify({ href: url, body })));
}).on('error', () => process.exit(1));
if (args[0] === 'open' || args[0] === 'goto') load(args[1]);
if (args[0] === 'eval') { const page = JSON.parse(fs.readFileSync(state)); console.log(JSON.stringify(args[1] === 'location.href' ? page.href : page.body)); }
`;

test('a page the CLI browser opens is filtered: a redirect to a local address is refused and named', { skip: process.platform === 'win32', timeout: 60_000 }, async t => {
  const bin = await mkdtemp(join(tmpdir(), 'melo-npx-')), path = process.env.PATH;
  await writeFile(join(bin, 'npx'), STAND_IN);
  await chmod(join(bin, 'npx'), 0o755);
  process.env.PATH = bin + delimiter + path;
  let secret = 0;
  const inside = createServer((_, response) => { secret++; response.end('secret '.repeat(40)); });
  const page = createServer((request, response) => request.url === '/away' ? response.writeHead(302, { location: `http://127.0.0.1:${inside.address().port}/admin` }).end() : response.end('readable text '.repeat(20)));
  for (const server of [inside, page]) { server.listen(0, '127.0.0.1'); await once(server, 'listening'); }
  // Exercise the configured npx fallback without invoking the locally installed binary.
  const prior = process.env.MELO_PLAYWRIGHT_CLI_PACKAGE;
  process.env.MELO_PLAYWRIGHT_CLI_PACKAGE = '@playwright/cli@fixture';
  const { createPlaywrightSession } = await import('./playwrightFetcher.js');
  if (prior === undefined) delete process.env.MELO_PLAYWRIGHT_CLI_PACKAGE;
  else process.env.MELO_PLAYWRIGHT_CLI_PACKAGE = prior;
  const session = createPlaywrightSession({ sessionName: 'melo-filter-test', idleCloseMs: null });
  t.after(() => session.close());
  t.after(async () => { process.env.PATH = path; for (const server of [inside, page]) { server.closeAllConnections(); server.close(); } await rm(bin, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${page.address().port}`;
  const guard = createNetworkGuard({ config: {}, allow: [url] });
  assert.match((await session.fetchPage(`${url}/`, { guard })).content, /readable text/);
  const refused = await session.fetchPage(`${url}/away`, { guard });
  assert.equal(refused.content, null);
  assert.equal(refused.blocked.code, 'LOCAL_ADDRESS');
  assert.match(refused.blocked.url, /\/admin$/);
  assert.equal(secret, 0);
  guard.approve(refused.blocked);
  assert.match((await session.fetchPage(`${url}/away`, { guard })).content, /secret/);
  // The next page has a guard of its own, so that yes does not carry over.
  assert.equal((await session.fetchPage(`${url}/away`)).blocked.code, 'LOCAL_ADDRESS');
});
