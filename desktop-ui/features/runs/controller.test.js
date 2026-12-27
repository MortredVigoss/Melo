// This fixture asserts Chinese copy explicitly; production defaults follow the device.
import { setLanguage } from '../../i18n.js';
setLanguage('zh-CN');
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { installRunsFeature } from './index.js';

const row = (id, status = 'running') => ({ runId: `run-${id}`, requestId: `request-${id}`, chatId: `chat-${id}`, kind: 'chat', title: `<b>问题 ${id}</b>`, status, startedAt: 0 });

function harness(t) {
  const { document } = new JSDOM('<main></main>').window;
  const state = { runs: [], notices: [], view: null, sending: false, idle: false, here: true, unread: [], fail: null, reply: null }, calls = [], toasts = [], followed = [];
  let refreshes = 0;
  const main = document.querySelector('main');
  let feature;
  const paint = () => { main.innerHTML = feature.renderLiveRuns(); };
  feature = installRunsFeature({
    getBootstrap: () => ({ chats: [{ id: 'chat-a', title: '周报' }, { id: 'chat-b', title: 'New chat' }] }),
    api: async (path, options = {}) => {
      calls.push([path, options.body]);
      if (state.fail) throw state.fail;
      if (options.signal) return new Promise((resolve, reject) => { state.wake = resolve; options.signal.addEventListener('abort', () => reject(options.signal.reason)); });
      return { runs: state.runs, unread: state.unread, notice: 7, notices: state.notices.splice(0), ...(state.revision ? { revision: state.revision } : {}) };
    },
    render: paint, bgRender: paint, notify: ({ text }) => toasts.push(text), refreshBootstrap: async () => { refreshes++; return state.refreshPage?.(); },
    chatInView: () => state.view, followRuns: runs => followed.push(runs.map(run => run.runId)), settledHere: id => id === undefined || id === 'request-mine', endedHere: id => state.ended === id,
    sendingHere: () => state.sending, pageIdle: () => state.idle, userHere: () => state.here, replyInView: () => state.reply,
    escapeHtml: value => String(value ?? '').replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`),
  });
  t.after(() => clearTimeout(feature.getState().timer));
  paint();
  return { feature, state, calls, toasts, followed, main, refreshes: () => refreshes,
    press: selector => feature.actions[main.querySelector(selector).dataset.action]({ trigger: main.querySelector(selector) }) };
}

test('the bar names what runs and what waits; the list opens a chat and stops a run', async t => {
  const h = harness(t);
  assert.equal(h.main.innerHTML, '', 'nothing runs, nothing is shown');
  h.state.runs = [row('a'), row('b', 'waiting')];
  await h.feature.refresh();
  assert.deepEqual(h.followed, [['run-a', 'run-b']]);
  assert.match(h.main.textContent, /1 项在等你确认/);
  await h.press('[data-action=toggle-live-runs]');
  const rows = [...h.main.querySelectorAll('.live-run')];
  assert.deepEqual(rows.map(item => item.querySelector('.live-run__title').textContent), ['周报', '<b>问题 b</b>'], 'the name of the chat, else the words of the user as text');
  assert.match(rows[1].textContent, /在等你确认/);
  assert.equal(rows[0].querySelector('[data-action=open-chat]').dataset.chatId, 'chat-a');
  h.state.runs = [row('b', 'waiting')];
  await h.press('[data-run-id=run-a]');
  assert.deepEqual(h.calls.find(([path]) => path === '/api/runs/stop'), ['/api/runs/stop', { runId: 'run-a' }]);
  assert.equal(h.main.querySelectorAll('.live-run').length, 1);
  h.feature.closeOnOutsideClick({ target: h.main });
  assert.equal(h.main.querySelector('.live-run'), null);
  h.state.ended = 'request-b';
  h.feature.closeOnOutsideClick({ target: h.main });
  assert.doesNotMatch(h.feature.renderLiveRuns(), /live-runs/, 'a run that ended here is gone before the next list');
});

test('a run that ends out of sight is told once, and a failed read keeps the list', async t => {
  const h = harness(t);
  h.state.runs = [row('a'), row('mine')];
  await h.feature.refresh();
  h.state.fail = new Error('offline');
  await h.feature.refresh();
  assert.match(h.main.textContent, /正在运行 2 项/);
  h.state.fail = null;
  h.state.runs = [];
  h.state.notices = [{ runId: 'run-a', chatId: 'chat-a', title: '问题 a', text: '已完成' }, { runId: 'run-mine', chatId: 'chat-mine', title: 'mine', text: '已完成' }];
  await h.feature.refresh();
  assert.deepEqual(h.toasts, ['「问题 a」已完成'], 'this window said the end of its own run already');
  assert.equal(h.refreshes(), 1);
  assert.equal(h.calls.at(-1)[0], '/api/runs?notice=7');
  assert.equal(h.main.innerHTML, '');
  h.state.idle = true;
  const reads = h.calls.length;
  await h.feature.refresh();
  assert.equal(h.calls.length, reads, 'a hidden window does not ask');
});

const news = (id, text = '已完成', extra = {}) => ({ id: 1, kind: 'done', runId: `run-${id}`, chatId: `chat-${id}`, title: `问题 ${id}`, text, ...extra });
const mark = (id, notice = 1) => ({ chatId: `chat-${id}`, notice, kind: 'done', title: `问题 ${id}`, text: '已完成' });

test('several ends at once are each told, and stay marked until their chat is on screen before the user', async t => {
  const h = harness(t);
  h.state.runs = [row('a'), row('b'), row('c')];
  await h.feature.refresh();
  h.state.runs = [];
  h.state.notices = [news('a', '在等你确认'), news('a'), news('b', '没有完成'), news('c')];
  h.state.unread = [mark('a'), mark('b'), mark('c')];
  await h.feature.refresh();
  assert.deepEqual(h.toasts, ['「问题 a」已完成', '「问题 b」没有完成', '「问题 c」已完成'], 'one line per task');
  assert.match(h.main.textContent, /3 段对话有新消息/);
  await h.press('[data-action=toggle-live-runs]');
  assert.deepEqual([...h.main.querySelectorAll('.live-run.is-new [data-action=open-chat]')].map(node => node.dataset.chatId), ['chat-a', 'chat-b', 'chat-c']);

  // The chat is on screen, but the user is in another app.
  h.state.here = false; h.state.view = 'chat-b';
  h.feature.followAfterRender();
  await new Promise(done => setTimeout(done));
  assert.equal(h.calls.some(([path]) => path === '/api/runs/seen'), false);
  h.state.here = true; h.state.unread = [mark('a'), mark('c')];
  await h.feature.refresh();
  assert.deepEqual(h.calls.filter(([path]) => path === '/api/runs/seen'), [['/api/runs/seen', { chatId: 'chat-b', notice: 1 }]]);
  assert.equal(h.main.querySelectorAll('.live-run.is-new').length, 2);
});

// The page listens again a moment after a reply has ended. By then the user can be in another chat.
test('a reply that was on screen to its end is no news when the list tells it late', async t => {
  const h = harness(t), told = (id, requestId, notice = 1) => ({ ...mark(id, notice), requestId });
  const show = (view, reply = null) => { Object.assign(h.state, { view, reply }); h.feature.followAfterRender(); };
  const marked = () => [...h.main.querySelectorAll('.live-run.is-new [data-action=open-chat]')].map(node => node.dataset.chatId);
  const seen = () => h.calls.filter(([path]) => path === '/api/runs/seen').map(([, body]) => body);
  h.state.runs = [row('a')];
  await h.feature.refresh();
  await h.press('[data-action=toggle-live-runs]');
  show('chat-a');
  show('chat-a', 'request-a');
  show('chat-b');
  h.state.runs = [];
  h.state.unread = [told('a', 'request-a')];
  await h.feature.refresh();
  assert.equal(h.main.innerHTML, '', 'the user saw it end');
  assert.deepEqual(seen(), [{ chatId: 'chat-a', notice: 1 }], 'the service is told, up to that reply');

  // What came to that chat afterwards was not on screen: a reminder, and the next reply.
  h.state.unread = [mark('a', 2)];
  await h.feature.refresh();
  await h.press('[data-action=toggle-live-runs]');
  assert.deepEqual(marked(), ['chat-a']);
  h.state.unread = [told('a', 'request-a2', 3)];
  await h.feature.refresh();
  assert.deepEqual(marked(), ['chat-a']);

  // A reply that ended on screen while the user was in another app, and a notification that opened another chat.
  h.state.here = false;
  show('chat-c', 'request-c');
  h.state.here = true;
  show('chat-b');
  h.state.unread = [told('c', 'request-c', 4)];
  await h.feature.refresh();
  assert.deepEqual(marked(), ['chat-c']);
  assert.equal(seen().length, 1);
});

test('a look at the list that finds nothing new goes straight back to listening', async t => {
  const h = harness(t);
  h.state.revision = 5;
  await h.feature.refresh();
  const listening = async () => { h.state.wake = null; for (let turn = 0; turn < 50 && !h.state.wake; turn++) await new Promise(done => setTimeout(done, 1)); return Boolean(h.state.wake); };
  assert.equal(await listening(), true);
  // The user comes back to the window: the page looks for itself, and nothing has changed since.
  await h.feature.refresh();
  assert.equal(await listening(), true, 'what comes due next would be told seconds late');
  // A service that answers a listener at once with nothing new is asked again later, not in a circle.
  const asked = h.calls.length;
  h.state.wake({ runs: [], unread: [], notice: 7, notices: [], revision: 5 });
  assert.equal(await listening(), false);
  assert.equal(h.calls.length, asked);
});

test('a reminder wakes the page, which reads its chat again and says it there too', async t => {
  const h = harness(t);
  Object.assign(h.state, { revision: 5, view: 'chat-a' });
  await h.feature.refresh();
  while (!h.state.wake) await new Promise(done => setTimeout(done, 1));
  assert.equal(h.calls.at(-1)[0], '/api/runs?wait=1&after=5&notice=7');
  const wake = h.state.wake; h.state.wake = null;
  wake({ runs: [], unread: [mark('a', 8)], notice: 8, revision: 6, notices: [news('x', '到提醒时间了', { kind: 'reminder', chatId: 'chat-a', title: '买菜' })] });
  while (!h.state.wake) await new Promise(done => setTimeout(done, 1));
  assert.equal(h.refreshes(), 1);
  assert.deepEqual(h.toasts, ['「买菜」到提醒时间了']);
  assert.deepEqual(h.calls.slice(-2), [['/api/runs/seen', { chatId: 'chat-a', notice: 8 }], ['/api/runs?wait=1&after=6&notice=8', undefined]]);

  // An answer that reaches a hidden window is not used up: it is asked for again.
  h.state.idle = true;
  h.state.wake({ runs: [], notice: 9, revision: 7, notices: [news('b')] });
  await new Promise(done => setTimeout(done, 5));
  assert.equal(h.toasts.length, 1);
  h.state.idle = false;
  await h.feature.refresh();
  assert.equal(h.calls.filter(([path]) => path === '/api/runs?notice=8').length, 1);
});

test('notice acknowledgment follows a successful read of the right chat, even after a lost refresh', async t => {
  for (const failure of ['throw','unapplied','switched']) {
    const h=harness(t), log=[];
    h.state.view='chat-a';
    h.state.notices=[news('a')]; h.state.unread=[mark('a')];
    const acks=()=>h.calls.filter(([path])=>path==='/api/runs/seen');
    h.state.refreshPage=()=>{
      log.push('read');
      if (failure==='throw') throw Error('offline');
      if (failure==='unapplied') return false;
      h.state.view='chat-b';
      return true;
    };
    await h.feature.refresh();
    assert.deepEqual(log,['read']);
    assert.equal(acks().length,0,failure);
    assert.equal(h.feature.getState().unread.length,1);
    h.state.view='chat-a';
    h.state.refreshPage=()=>{assert.equal(acks().length,0);log.push('read');return true;};
    await h.feature.refresh();
    assert.equal(log.length,2);
    assert.deepEqual(acks(),[['/api/runs/seen',{chatId:'chat-a',notice:1}]]);
  }
});

test('notification selection survives cold startup, refreshes stale lists and respects the newest selection',async () => {
  const { createNotificationOpener } = await import('./controller.js');
  let ready=false, chats=[], read=0, fail=true;
  const opened=[],missing=[];
  const opener=createNotificationOpener({
    ready:()=>ready, exists:id=>chats.includes(id),
    refresh:async()=>{ read++; if (fail) return false; chats=['first','newest'];return true; },
    open:async id=>opened.push(id), missing:id=>missing.push(id),
  });
  await opener.request('first');assert.equal(read,0);
  ready=true;
  await opener.flush();assert.deepEqual(opened,[]);
  fail=false;await opener.flush();assert.deepEqual(opened,['first']);
  chats=[];await Promise.all([opener.request('first'),opener.request('newest')]);
  assert.deepEqual(opened,['first','newest']);
  await opener.request('deleted');assert.deepEqual(missing,['deleted']);
  assert.deepEqual(opened,['first','newest']);
});

test('a read acknowledged during refresh clears the temporarily rendered unread badge', async t => {
  const h=harness(t);
  h.state.view='chat-a';
  h.state.notices=[news('a')];h.state.unread=[mark('a')];
  h.state.refreshPage=()=>{
    h.main.innerHTML=h.feature.renderLiveRuns();
    assert.ok(h.main.querySelector('.live-runs.has-news'));
    return true;
  };
  await h.feature.refresh();
  assert.equal(h.main.querySelector('.live-runs'),null);
  assert.equal(h.calls.filter(([path])=>path==='/api/runs/seen').length,1);
});
