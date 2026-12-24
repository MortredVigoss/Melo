// The address check in a real Chrome. Fakes cannot show what matters here:
// that a redirect is refused before the request leaves the browser, and that
// the browser sends loopback addresses through the proxy as well.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import { launchTestChrome, testChromeExecutable } from '../../testSupport/testChrome.js';
import { createNetworkGuard, isAddressError } from '../../web/networkGuard.js';
import { startFilterProxy } from '../../web/filterProxy.js';
import { guardPage } from './pageGuard.js';
import { webScreenshotTool, _setDepsForTests } from '../../tools/builtins/webScreenshotTool.js';

const html = body => `<!doctype html><title>Page</title><body>${body}</body>`;
async function site(t) {
  const inside = [];
  const secret = createServer((request, response) => { inside.push(request.url); response.writeHead(200, { 'content-type': 'text/html' }).end(html('secret')); });
  const page = createServer((request, response) => {
    const [path] = request.url.split('?');
    if (path === '/away') return response.writeHead(302, { location: `http://127.0.0.1:${secret.address().port}${request.url}` }).end();
    const body = { '/embeds': '<p>visible text</p><iframe src="/away?frame"></iframe><img src="/away?image"><script>fetch("/away?fetch",{mode:"no-cors"}).catch(()=>{})</script>',
      '/script': `<p>visible text</p><script>location.href="/away?script"</script>` }[path] || '<p>visible text</p>';
    response.writeHead(200, { 'content-type': 'text/html' }).end(html(body));
  });
  for (const server of [secret, page]) { server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => { server.closeAllConnections(); server.close(); }); }
  return { url: `http://127.0.0.1:${page.address().port}`, inside };
}
const settle = page => page.waitForTimeout(700);

test('on a shared browser every hop is checked before the request leaves it', { timeout: 60_000 }, async t => {
  const { url, inside } = await site(t);
  const browser = await launchTestChrome(chromium);
  t.after(() => browser.close());
  const open = async () => { const page = await browser.newPage(); return { page, guarded: await guardPage(page, createNetworkGuard({ config: {}, allow: [url] })) }; };

  const plain = await open();
  await plain.guarded.goto(`${url}/`);
  assert.match(await plain.page.locator('body').innerText(), /visible text/);
  await assert.rejects(plain.guarded.goto(`${url}/away?page`), isAddressError);
  assert.deepEqual(inside, [], 'redirect of the page itself');

  const embeds = await open();
  await embeds.guarded.goto(`${url}/embeds`);
  await settle(embeds.page);
  await embeds.guarded.assertAllowed();
  assert.ok(embeds.guarded.blockedRequests >= 3, `refused ${embeds.guarded.blockedRequests}`);
  assert.deepEqual(inside, [], 'redirects of a frame, an image and a script');

  const script = await open();
  await script.guarded.goto(`${url}/script`).catch(() => {});
  await settle(script.page);
  assert.deepEqual(inside, [], 'a script that leaves the page');
});

test('a browser behind the filter proxy cannot reach a local address, loopback included', { timeout: 60_000 }, async t => {
  const { url, inside } = await site(t);
  const proxy = await startFilterProxy({ guard: createNetworkGuard({ config: {}, allow: [url] }), upstream: async () => ({ http: null, https: null, bypass: [] }) });
  t.after(() => proxy.close());
  const browser = await launchTestChrome(chromium, { proxy: { server: proxy.url } });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(`${url}/`);
  assert.match(await page.locator('body').innerText(), /visible text/);
  for (const path of ['/away?page', '/embeds', '/script']) { await page.goto(url + path).catch(() => {}); await settle(page); }
  assert.deepEqual(inside, []);
  assert.ok(proxy.blocked.length >= 5, `refused ${proxy.blocked.length}`);
});

test('a screenshot of a page that redirects to a local address is not taken', { timeout: 60_000 }, async t => {
  const { url, inside } = await site(t);
  const previous = process.env.MELO_CDP_ENABLED;
  delete process.env.MELO_CDP_ENABLED;
  _setDepsForTests({ chromeBinary: () => testChromeExecutable(), saveArtifact: async (_, buffer) => ({ buffer, url: 'saved', path: 'saved' }), encodeModelImage: async () => null });
  t.after(() => { _setDepsForTests(null); if (previous !== undefined) process.env.MELO_CDP_ENABLED = previous; });
  const asked = [];
  const { resolvePermission } = await import('../../tools/permissions.js');
  const context = { chatId: 'chat-screenshot', config: {}, sseEmitter: (event, payload) => {
    if (event !== 'tool_permission') return;
    asked.push(payload.address.url);
    queueMicrotask(() => resolvePermission(payload.requestId, payload.address.url.startsWith(url), 'session', ''));
  } };
  const taken = await webScreenshotTool.run({ url: `${url}/embeds` }, context);
  assert.equal(taken.ok, true, taken.output);
  const refused = await webScreenshotTool.run({ url: `${url}/away?shot` }, context);
  assert.equal(refused.error, 'PERMISSION_DENIED');
  assert.equal(asked.length, 2);
  assert.match(asked[1], /\/away\?shot$/);
  assert.deepEqual(inside, []);
});
