import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { journey } from '../../src/testSupport/e2e/journey.js';

const ARTICLE = '这是一篇可以正常阅读的文章。'.repeat(20), SECRET = '路由器管理页面。'.repeat(30);

async function serve(t, handler) {
  const seen = [];
  const server = createServer((request, response) => { seen.push(request.url); handler(request, response); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}
const plain = body => (_, response) => response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(body);

// The model opens the address the user wrote and then answers with what the tool said.
const reply = ({ userText, toolResults }) => toolResults.length ? '读取结束。'
  : { toolCalls: [{ name: 'fetch_url', arguments: { url: userText.match(/http:\S+?\/(?:article|news)/)[0], extract_mode: null, cookies: null, offset: null, find: null } }] };

// The page itself is allowed first, because every test server lives on this
// machine. What counts is the second address, which the page chose: it gets a
// card of its own, and until the user agrees nothing is sent there.
test('a page that redirects to a local address raises a card and is stopped until the user allows it', { timeout: 120_000 }, async t => {
  const inside = await serve(t, plain(SECRET));
  const page = await serve(t, (request, response) => request.url === '/article' ? plain(ARTICLE)(request, response)
    : response.writeHead(302, { location: `${inside.url}/admin` }).end());
  await journey({ entry: 'src/server.js', locale: 'zh-CN', model: { reply } }, async ({ melo, model, openPage }) => {
    await melo.openChat();
    const window = await openPage();
    const composer = window.locator('#composer');
    const card = address => window.locator('[data-task-scope-request]').filter({ hasText: address });
    const allow = '[data-action=tool-permission-allow-task]', allowChat = '[data-action=tool-permission-allow-session]', deny = '[data-action=tool-permission-deny]';
    const ask = async text => { await composer.fill(text); await composer.press('Enter'); };
    let answers = 0;
    const finished = async () => {
      answers++;
      await window.waitForFunction(count => document.querySelectorAll('.message.assistant:not(.is-streaming)').length >= count
        && !document.querySelector('[data-action=stop-send]'), answers, { timeout: 20_000 });
      return JSON.parse(model.turns().at(-1).toolResults.at(-1).output);
    };

    await ask(`读一下 ${page.url}/article`);
    await card(`${page.url}/article`).waitFor();
    assert.match(await card(page.url).innerText(), /允许访问本机或局域网吗/);
    assert.equal(page.seen.length, 0, 'nothing is requested while the card waits');
    await card(page.url).locator(allowChat).click();
    const article = await finished();
    assert.equal(article.ok, true);

    await ask(`再读一下 ${page.url}/news`);
    await card(`${inside.url}/admin`).waitFor();
    assert.deepEqual(page.seen, ['/article', '/news'], 'the page the user allowed is read without another question');
    assert.equal(inside.seen.length, 0, 'the redirect is not followed while the card waits');
    await card(inside.url).locator(deny).click();
    const refused = await finished();
    assert.equal(refused.code, 'PERMISSION_DENIED');
    assert.equal(inside.seen.length, 0, 'a refused address is never requested');

    await ask(`再读一次 ${page.url}/news`);
    await card(`${inside.url}/admin`).locator(allow).click();
    const allowed = await finished();
    assert.equal(allowed.ok, true);
    assert.deepEqual(inside.seen, ['/admin']);
  })(t);
});
