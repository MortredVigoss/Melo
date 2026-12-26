// The browser every chat shares: who sees which page, and when the browser itself is closed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { SharedBrowser } from './browserPages.js';

class Page extends EventEmitter {
  constructor(opener = null) { super(); this.from = opener; this.closed = false; }
  async opener() { return this.from; }
  isClosed() { return this.closed; }
  async close() { if (this.closed) return; this.closed = true; this.emit('close'); }
}
class Browser extends EventEmitter {
  list = [new Page()];
  pages() { return this.list.filter(page => !page.closed); }
  async newPage() { const page = new Page(); this.list.push(page); this.emit('page', page); await null; return page; }
  popup(opener) { const page = new Page(opener); this.list.push(page); this.emit('page', page); return page; }
  async close() { this.closed = true; for (const page of this.list) await page.close(); this.emit('close'); }
  cookies() { return this.closed === undefined ? ['shared'] : []; }
}
const settle = () => new Promise(resolve => setImmediate(resolve));
function setup() {
  const launched = [];
  const shared = new SharedBrowser(async () => { const browser = new Browser(); launched.push(browser); return browser; });
  return { shared, launched };
}

test('two chats share one browser and its sign-ins, and see only their own pages', async () => {
  const { shared, launched } = setup();
  const [a, b] = await Promise.all([shared.session().context(), shared.session().context()]);
  assert.equal(launched.length, 1);
  assert.equal(a.pages().length, 1, 'the first one takes the blank page of the new window');
  assert.equal(b.pages().length, 0);
  const seen = { a: [], b: [] };
  a.on('page', page => seen.a.push(page)); b.on('page', page => seen.b.push(page));
  const [pageA, pageB] = await Promise.all([a.newPage(), b.newPage()]);
  await settle();
  assert.deepEqual([seen.a, seen.b], [[pageA], [pageB]]);
  const popup = launched[0].popup(pageB);
  await settle();
  assert.equal(b.pages().includes(popup), true, 'a page opened by a page of B belongs to B');
  assert.equal(a.pages().includes(popup), false);
  assert.deepEqual(b.cookies(), ['shared'], 'everything else is the shared browser');
});

test('a page the user opens by hand goes to the chat that used the browser last', async () => {
  const { shared, launched } = setup();
  const first = shared.session(), second = shared.session();
  const a = await first.context(), b = await second.context();
  first.used();
  const page = launched[0].popup(null);
  await settle();
  assert.equal(a.pages().includes(page), true);
  assert.equal(b.pages().includes(page), false);
});

test('ending one chat closes its pages only; the last one closes the browser, and a later call starts it again', async () => {
  const { shared, launched } = setup();
  const first = shared.session(), second = shared.session();
  const a = await first.context(), b = await second.context();
  const pageA = await a.newPage(), pageB = await b.newPage();
  let told = 0; a.on('close', () => { told++; });
  await first.close();
  assert.deepEqual([pageA.closed, pageB.closed, told, launched[0].closed], [true, false, 1, undefined]);
  await second.close();
  assert.equal(launched[0].closed, true);
  await (await first.context()).newPage();
  assert.equal(launched.length, 2);
});

test('when the user closes the window every chat learns it, and the next call opens a new one', async () => {
  const { shared, launched } = setup();
  const sessions = [shared.session(), shared.session()];
  const views = await Promise.all(sessions.map(session => session.context()));
  let told = 0; for (const view of views) view.once('close', () => { told++; });
  await launched[0].close();
  assert.equal(told, 2);
  const next = await sessions[0].context();
  assert.equal(launched.length, 2);
  assert.equal(next.pages().length, 1);
});
