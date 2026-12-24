// The approval card around the network guard, through the real executor and
// real servers on loopback: what the user allows is opened, nothing else is.
import { createUnattendedAuthority } from '../safety/unattended.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeTool } from '../testSupport/directAgentFixture.js';
import { resolvePermission, getSessionPermissions, clearSessionPermissions, endTaskToolPermissions } from './permissions.js';
import { createRequestContext } from '../runtime/requestContext.js';
import { fetchUrlTool } from './builtins/fetchUrlTool.js';
import { pdfTool } from './builtins/pdfTool.js';
import { browserClickTool, browserOpenTool, browserSnapshotTool } from './builtins/browserTools.js';
import { createNetworkGuard } from '../web/networkGuard.js';
import { guardPage } from '../services/browser/pageGuard.js';

const BODY = 'Readable text of the page. '.repeat(12);
let home, previousHome;
test.before(async () => { previousHome = process.env.MELO_HOME; home = await mkdtemp(join(tmpdir(), 'melo-network-access-')); process.env.MELO_HOME = home; });
test.after(async () => { if (previousHome === undefined) delete process.env.MELO_HOME; else process.env.MELO_HOME = previousHome; await rm(home, { recursive: true, force: true }); });

async function serve(t, handler) {
  const seen = [];
  const server = createServer((request, response) => { seen.push(request.url); handler(request, response); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}
const text = (_, response) => response.writeHead(200, { 'content-type': 'text/plain' }).end(BODY);

/** `answer(address, index)` returns a scope, or false to refuse. */
function turn(chatId, answer, surface = {}) {
  const cards = [];
  const context = Object.freeze({ ...createRequestContext({ chatId, requestId: `turn-${Math.random()}`, home }), ...surface });
  const sseEmitter = (event, payload) => {
    if (event !== 'tool_permission') return;
    cards.push(payload);
    const scope = answer(payload.address, cards.length - 1);
    queueMicrotask(() => resolvePermission(payload.requestId, Boolean(scope), scope || 'once', ''));
  };
  const options = { chatId, sseEmitter, requestContext: context, config: {} };
  return { cards, context, options, run: (tool, args) => executeTool(tool, args, options) };
}

test('a redirect to a local address raises its own card; refused, the address is never requested, in this turn without asking twice', async t => {
  const inside = await serve(t, text);
  const page = await serve(t, (_, response) => response.writeHead(302, { location: `${inside.url}/admin` }).end());
  const { cards, run } = turn('chat-redirect', address => address.url.startsWith(page.url) && 'task');
  const result = await run(fetchUrlTool, { url: `${page.url}/article`, extract_mode: 'direct' });
  assert.deepEqual(cards.map(card => [card.toolIds, card.address.url]), [[['fetch_url'], `${page.url}/article`], [['fetch_url'], `${inside.url}/admin`]]);
  assert.equal(result.code, 'PERMISSION_DENIED');
  assert.equal(result.meta.blockedAddress, true);
  assert.equal((await run(fetchUrlTool, { url: `${inside.url}/admin`, extract_mode: 'direct' })).code, 'PERMISSION_DENIED');
  assert.equal(cards.length, 2);
  assert.equal(inside.seen.length, 0);
});

test('a yes for this turn ends with it; a yes for this chat stays, is listed and can be withdrawn', async t => {
  const page = await serve(t, text);
  const args = { url: `${page.url}/`, extract_mode: 'direct' }, chat = 'chat-scope';
  const first = turn(chat, () => 'task');
  assert.equal((await first.run(fetchUrlTool, args)).ok, true);
  assert.equal((await first.run(fetchUrlTool, args)).ok, true);
  assert.equal(first.cards.length, 1);
  endTaskToolPermissions(first.context);
  const second = turn(chat, () => 'session');
  await second.run(fetchUrlTool, args);
  assert.equal(second.cards.length, 1, 'the next turn asks again');
  const third = turn(chat, () => false);
  assert.equal((await third.run(fetchUrlTool, args)).ok, true);
  assert.equal(third.cards.length, 0);
  assert.equal(getSessionPermissions(chat).allow.length, 1);
  assert.equal(turn('another-chat', () => false).cards.length, 0);
  assert.equal((await turn('another-chat', () => false).run(fetchUrlTool, args)).code, 'PERMISSION_DENIED');
  clearSessionPermissions(chat);
  const fourth = turn(chat, () => false);
  assert.equal((await fourth.run(fetchUrlTool, args)).code, 'PERMISSION_DENIED');
  assert.equal(fourth.cards.length, 1);
});

test('parallel reads of one address share a card, and "always" is no answer to it', async t => {
  const page = await serve(t, text);
  const { cards, options } = turn('chat-parallel', () => false);
  let answer;
  options.sseEmitter = (event, payload) => { if (event === 'tool_permission') { cards.push(payload); answer?.(); } };
  const asked = new Promise(resolve => { answer = resolve; });
  const reads = [1, 2, 3].map(id => executeTool(fetchUrlTool, { url: `${page.url}/${id}`, extract_mode: 'direct' }, options));
  await asked;
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(cards.length, 1);
  assert.equal((await resolvePermission(cards[0].requestId, true, 'always', '')).ok, false);
  assert.equal((await resolvePermission(cards[0].requestId, true, 'once', '')).ok, true);
  assert.deepEqual((await Promise.all(reads)).map(result => result.ok), [true, true, true]);
  assert.equal(cards.length, 1);
});

test('without a way to ask nothing is opened, and a metadata address is not even asked about', async t => {
  const page = await serve(t, text);
  // As Telegram and Discord turns are marked.
  const { cards, run } = turn('chat-silent', () => 'task', { permissionSurface: 'none' });
  assert.equal((await run(fetchUrlTool, { url: page.url })).code, 'PERMISSION_NO_SURFACE');
  assert.equal((await run(fetchUrlTool, { url: 'http://169.254.169.254/latest/meta-data' })).code, 'ADDRESS_BLOCKED');
  assert.equal((await pdfTool.run({ action: 'read', path: 'http://169.254.169.254/x.pdf' }, { config: {} })).error, 'ADDRESS_BLOCKED');
  assert.equal(cards.length, 0);
  assert.equal(page.seen.length, 0);
});

test('a run without the user opens nothing local, asks nothing and lists the address as waiting', async t => {
  const page = await serve(t, text);
  const unattended = createUnattendedAuthority({ root: home });
  const { cards, run } = turn('chat-unattended', () => 'task', { unattended });
  const refused = await run(fetchUrlTool, { url: page.url });
  assert.equal(refused.code, 'PERMISSION_NO_SURFACE');
  assert.deepEqual(unattended.waiting(), [{ operation: 'fetch_url', target: new URL(page.url).host }]);
  assert.equal(cards.length, 0);
  assert.equal(page.seen.length, 0);
});

test('a local page the user allowed is read directly and its address is not sent to the remote reader', async t => {
  const page = await serve(t, text);
  let remote = 0;
  const { options } = turn('chat-direct', () => 'task');
  const result = await executeTool({ ...fetchUrlTool, run: (args, context) => fetchUrlTool.run(args, { ...context, _fetchViaJina: async () => { remote++; return BODY; } }) }, { url: page.url }, options);
  assert.equal(result.ok, true);
  assert.equal(result.meta.method, 'direct');
  assert.equal(remote, 0);
});

test('waiting for the answer does not use up the time of the tool, working does', async () => {
  const run = async (work, waiting) => executeTool({ id: 'probe', requiresPermission: false, timeout: 80, run: async (_, context) => {
    if (waiting) context.onExecutionState('waiting');
    await new Promise(resolve => setTimeout(resolve, work));
    if (waiting) context.onExecutionState('running');
    return { ok: true, output: 'done' };
  } }, {}, { requestContext: createRequestContext({ chatId: 'chat-clock', home }), config: {} });
  assert.equal((await run(200, true)).ok, true);
  assert.equal((await run(200, false)).code, 'TIMEOUT');
});

test('a click that leads to a local address is held, asked about, and followed after a yes', async () => {
  const visited = [];
  let route, landed = 'https://site.test/';
  const request = url => ({ url: () => url, method: () => 'GET', isNavigationRequest: () => true, frame: () => 'main' });
  const navigate = async url => {
    let open = false;
    await route({ continue: async () => { open = true; }, abort: async () => {} }, request(url));
    if (!open) throw new Error('net::ERR_BLOCKED_BY_CLIENT');
    visited.push(url); landed = url;
  };
  const page = { mainFrame: () => 'main', route: async (_, handler) => { route = handler; }, url: () => landed, goto: navigate,
    evaluate: async () => 'panel', click: async () => { await navigate('http://127.0.0.1:9/panel').catch(() => {}); } };
  const guarded = await guardPage(page, createNetworkGuard({ config: {} }));
  const registry = { getPage: () => page, getPageGuard: () => guarded, closePage: async () => {} };
  const use = (tool, answer) => { const { cards, options } = turn('chat-click', answer); return tool.run({ pageId: 'p', selector: 'a' }, { ...options, _pageRegistry: registry }).then(result => ({ result, cards })); };
  const refused = await use(browserClickTool, () => false);
  assert.equal(refused.result.error, 'PERMISSION_DENIED');
  assert.deepEqual(visited, []);
  const allowed = await use(browserClickTool, () => 'task');
  assert.equal(allowed.result.ok, true);
  assert.deepEqual(visited, ['http://127.0.0.1:9/panel']);
  // A page can also leave by itself between two calls.
  await navigate('http://127.0.0.1:10/').catch(() => {});
  assert.equal((await use(browserSnapshotTool, () => false)).result.error, 'PERMISSION_DENIED');
  assert.equal(visited.length, 1);
  let opened = 0;
  const open = turn('chat-open', () => false);
  assert.equal((await browserOpenTool.run({ url: 'http://127.0.0.1:9/' }, { ...open.options, _pageRegistry: { openPage: async () => { opened++; } } })).error, 'PERMISSION_DENIED');
  assert.equal(opened, 0, 'no browser starts before the answer');
});
