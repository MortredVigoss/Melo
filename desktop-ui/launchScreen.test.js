import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { buildLaunchScreen } from '../scripts/build-launch-screen.js';

const script = await readFile(new URL('./launchScreen.js', import.meta.url), 'utf8');
function fixture({ reduced = false, native = false, canvas = true, language = 'zh-CN' } = {}) {
  const dom = new JSDOM(`<body ${native ? 'data-native-launch="true"' : ''}><div id="app"></div></body>`, { url: 'http://localhost', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window, frames = new Map(), messages = [];
  let id = 0;
  w.matchMedia = () => ({ matches: reduced, addEventListener() {}, removeEventListener() {} });
  w.ResizeObserver = class { observe() {} disconnect() {} };
  w.requestAnimationFrame = callback => { frames.set(++id, callback); return id; };
  w.cancelAnimationFrame = key => frames.delete(key);
  w.HTMLCanvasElement.prototype.getContext = () => canvas ? new Proxy({}, { get: () => () => {} }) : null;
  if (native) w.webkit = { messageHandlers: { meloVoice: { postMessage: value => messages.push(value) } } };
  Object.defineProperty(w.navigator,"language",{value:language,configurable:true});
  w.eval(script);
  return { w, dom, frames, messages, page: w.document.querySelector('.melo-launch') };
}

test('startup stages reflect supplied state; no timer invents completed stages or percentages', () => {
  const f = fixture();
  f.w.MeloLaunch.show({ phase: 'service' });
  assert.match(f.page.textContent, /正在启动 Melo/);
  assert.equal(f.page.getAttribute('aria-busy'), 'true');
  f.w.MeloLaunch.show({ phase: 'workspace' });
  assert.match(f.page.textContent, /载入对话与偏好设置/);
  assert.equal(f.page.querySelector('progress,[role="progressbar"]'), null);
  f.w.MeloLaunch.dismiss(); assert.equal(f.frames.size, 0); f.dom.window.close();
});
test('failure details are inert text and retry invokes the supplied recovery once', () => {
  const f = fixture(); let retries = 0;
  f.w.MeloLaunch.show({ phase: 'error', detail: '<img src=x onerror=alert(1)>\nfailed' }, () => retries++);
  assert.equal(f.page.dataset.phase, 'error'); assert.equal(f.page.getAttribute('aria-busy'), 'false');
  assert.equal(f.page.querySelector('pre img'), null); assert.match(f.page.querySelector('pre').textContent, /<img/);
  f.page.querySelector('button').click(); f.page.querySelector('button').click();
  assert.equal(retries, 1);
  f.w.MeloLaunch.show({ phase: 'workspace' }); assert.equal(f.page.querySelector('[data-launch-recovery]').hidden, true);
  f.w.MeloLaunch.dismiss(); f.dom.window.close();
});
test('native retry uses the existing native bridge instead of reloading a disconnected HTML page', () => {
  const f = fixture({ native: true });
  f.w.MeloLaunch.show({ phase: 'error' }); f.page.querySelector('button').click();
  assert.deepEqual(JSON.parse(JSON.stringify(f.messages)), [{ action: 'retryLaunch' }]);
  f.w.MeloLaunch.dismiss(); f.dom.window.close();
});
test('hidden and reduced-motion loading screens do not keep rendering', () => {
  const f = fixture(); assert.ok(f.frames.size > 0);
  Object.defineProperty(f.w.document, 'hidden', { configurable: true, value: true });
  f.w.document.dispatchEvent(new f.w.Event('visibilitychange')); assert.equal(f.frames.size, 0);
  Object.defineProperty(f.w.document, 'hidden', { configurable: true, value: false });
  f.w.document.dispatchEvent(new f.w.Event('visibilitychange')); assert.equal(f.frames.size, 1);
  f.w.MeloLaunch.dismiss(); assert.equal(f.frames.size, 0); f.dom.window.close();
  const still = fixture({ reduced: true }); assert.equal(still.frames.size, 0);
  still.w.MeloLaunch.dismiss(); still.dom.window.close();
});
test('content remains usable when canvas is unavailable, and replacing the page disposes animation', async () => {
  const f = fixture({ canvas: false }); assert.match(f.page.textContent, /工作空间/);
  f.w.MeloLaunch.show({ phase: 'error', detail: 'offline' }); assert.equal(f.page.querySelector('button').disabled, false);
  f.w.MeloLaunch.dismiss(); f.dom.window.close();
  const running = fixture(); running.w.document.getElementById('app').replaceChildren();
  await Promise.resolve(); assert.equal(running.frames.size, 0); running.dom.window.close();
});
test('native bundle contains the same startup assets without network dependencies', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'melo-launch-'));
  try {
    const path = join(directory, 'Launch.html'); await buildLaunchScreen(path);
    const html = await readFile(path, 'utf8');
    assert.ok(html.includes(script)); assert.match(html, /__MELO_LAUNCH_STATE__/);
    assert.doesNotMatch(html, /<(script|link)[^>]+(?:src|href)=/);
    assert.match(html, /data-native-launch="true"/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('standalone startup uses system language and can adopt saved interface language',()=>{
 const f=fixture({language:'en-US'});assert.match(f.page.textContent,/Loading conversations/);
 f.w.MeloLaunch.setLanguage('ja');assert.match(f.page.textContent,/会話と設定/);
 f.w.MeloLaunch.dismiss();f.w.MeloLaunch.setLanguage('es');assert.equal(f.w.document.querySelector('.melo-launch'),null);f.dom.window.close();
});

const openingHost = await readFile(new URL('./openingHost.js', import.meta.url), 'utf8');

function openingFixture({ native = true, reduced = false, preview = false } = {}) {
  const dom = new JSDOM('<html lang="en"><body><div id="app"></div></body></html>', {
    url: 'http://localhost/' + (preview ? '?opening=1' : ''), runScripts: 'outside-only', pretendToBeVisual: true,
  });
  const w = dom.window;
  if (native) w.webkit = {messageHandlers: {meloVoice: {}}};
  w.matchMedia = () => ({matches: reduced});
  w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  w.HTMLDialogElement.prototype.close = function () { this.open = false; };
  w.eval(openingHost);
  return {dom, w, dialog: () => w.document.querySelector('.melo-opening-host')};
}

test('the opening runs once per app window and immediately reveals recovery', () => {
  const f = openingFixture();
  try {
    assert.ok(f.dialog().open);
    f.w.dispatchEvent(new f.w.Event('melo-launch-error'));
    assert.equal(f.dialog(), null);
    f.w.eval(openingHost);
    assert.equal(f.dialog(), null);
  } finally { f.dom.window.close(); }
});

test('opening respects reduced motion, ordinary workspace links and explicit browser previews', () => {
  for (const [options, shown] of [[{reduced:true},false],[{native:false},false],[{native:false,preview:true},true]]) {
    const f = openingFixture(options);
    try { assert.equal(Boolean(f.dialog()), shown); } finally { f.dom.window.close(); }
  }
});

test('only the local opening frame can end the presentation', () => {
  const f = openingFixture();
  try {
    const frame = f.dialog().querySelector('iframe').contentWindow;
    const end = (origin, source) => f.w.dispatchEvent(new f.w.MessageEvent('message', {
      origin, source, data: {type:'melo-opening-end',fade:false},
    }));
    end('https://example.invalid', frame);
    end('http://localhost', f.w);
    assert.ok(f.dialog().open);
    end('http://localhost', frame);
    assert.equal(f.dialog(), null);
  } finally { f.dom.window.close(); }
});

test('the opening starts with a crossed-out speaker, and a rejected opt-in returns to mute', async () => {
  const markup = await readFile(new URL('./opening/index.html', import.meta.url), 'utf8');
  const player = await readFile(new URL('./opening/player.js', import.meta.url), 'utf8');
  const dom = new JSDOM(markup, { url: 'http://localhost/opening/', runScripts: 'outside-only', pretendToBeVisual: true });
  try {
    const w = dom.window;
    w.matchMedia = () => ({ matches: false, addEventListener() {} });
    w.HTMLImageElement.prototype.decode = async () => {};
    const sound = w.document.querySelector('#sound');
    let plays = 0;
    w.AudioContext = class {
      state = 'suspended';
      async resume() { plays++; throw new Error('Playback unavailable'); }
      async close() {}
    };
    w.eval(player);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(plays, 0);
    assert.equal(w.document.querySelector('script[src="audio-bank.js"]'), null);
    assert.equal(sound.getAttribute('aria-pressed'), 'false');
    assert.ok(sound.querySelector('.mute-slash'));
    sound.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(plays, 1);
    assert.equal(sound.getAttribute('aria-pressed'), 'false');
  } finally { dom.window.close(); }
});


test('welcome hands off to the rendered workspace and reports the live localized caption while waiting', async () => {
  const f = openingFixture();
  try {
    const app = f.w.document.getElementById('app');
    const iframe = f.dialog().querySelector('iframe');
    const frame = iframe.contentWindow;
    const messages = [];
    frame.postMessage = (message, origin) => { assert.equal(origin, 'http://localhost'); messages.push(message); };
    const latest = type => messages.filter(message => message.type === type).at(-1);
    const present = source => f.w.dispatchEvent(new f.w.MessageEvent('message', {
      origin: 'http://localhost', source, data: {type: 'melo-opening-ready'},
    }));
    const settle = () => new Promise(resolve => setImmediate(resolve));
    app.innerHTML = '<section class="melo-launch"><p data-launch-caption>Loading conversations and preferences</p></section>';
    iframe.dispatchEvent(new f.w.Event('load'));
    const stateType = 'melo-opening-workspace-state';
    assert.deepEqual({ ...latest(stateType) }, { type: stateType, ready: false, label: 'Loading conversations and preferences' });
    present(f.w);
    assert.equal(latest('melo-opening-continue'), undefined);
    present(frame);
    app.querySelector('[data-launch-caption]').textContent = '会話と設定を読み込み中';
    await settle();
    assert.equal(latest(stateType).label, '会話と設定を読み込み中');
    assert.equal(latest('melo-opening-continue'), undefined);
    app.replaceChildren();
    await settle();
    assert.equal(latest(stateType).ready, false);
    assert.equal(latest('melo-opening-continue'), undefined);
    app.innerHTML = '<div data-neural-key="workspace"></div>';
    await settle();
    present(frame);
    assert.deepEqual({ ...latest(stateType) }, { type: stateType, ready: true, label: '' });
    assert.equal(messages.filter(message => message.type === 'melo-opening-continue').length, 1);
    assert.ok(f.dialog().open);
    f.w.dispatchEvent(new f.w.MessageEvent('message', {
      origin: 'http://localhost', source: frame, data: {type:'melo-opening-end',fade:false},
    }));
    assert.equal(f.dialog(), null);
  } finally { f.dom.window.close(); }
});

test('a workspace which is already available waits only for the welcome handoff', async () => {
  const f = openingFixture();
  try {
    const frame = f.dialog().querySelector('iframe').contentWindow;
    const messages = [];
    frame.postMessage = message => messages.push(message.type);
    f.w.document.getElementById('app').innerHTML = '<div data-neural-key="workspace"></div>';
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(messages.includes('melo-opening-continue'), false);
    const present = source => f.w.dispatchEvent(new f.w.MessageEvent('message', {
      origin: 'http://localhost', source, data: {type: 'melo-opening-ready'},
    }));
    present(f.w);
    assert.equal(messages.includes('melo-opening-continue'), false);
    present(frame);
    assert.equal(messages.at(-1), 'melo-opening-continue');
  } finally { f.dom.window.close(); }
});

for (const platform of ['desktop', 'iPhone silent', 'iPhone ringing']) {
  const iphone = platform.startsWith('iPhone');
  const ringing = platform === 'iPhone ringing';
  test(platform + ' uses its sound default and can cancel a pending decode', async () => {
    const markup = await readFile(new URL('./opening/index.html', import.meta.url), 'utf8');
    const player = await readFile(new URL('./opening/player.js', import.meta.url), 'utf8');
    const dom = new JSDOM(markup, { url: 'http://localhost/opening/', runScripts: 'outside-only', pretendToBeVisual: true });
    try {
      const w = dom.window, sound = w.document.getElementById('sound');
      const settle = () => new Promise(resolve => setImmediate(resolve));
      let clock = 0, ctx;
      Object.defineProperty(w.performance, 'now', { value: () => clock });
      w.matchMedia = () => ({ matches: false, addEventListener() {} });
      w.HTMLImageElement.prototype.decode = async () => {};
      if (iphone) {
        w.webkit = { messageHandlers: { meloOpening: { postMessage() {} } } };
        Object.defineProperty(w.navigator, 'audioSession', { value: { type: 'auto' } });
      }
      const starts = [], stops = [], pending = [];
      w.AudioContext = class {
        constructor() { ctx = this; this.currentTime = 0; this.state = 'suspended'; }
        async resume() { this.state = 'running'; }
        async suspend() { this.state = 'suspended'; }
        decodeAudioData() { return new Promise(resolve => pending.push(resolve)); }
        createGain() { return { connect() {}, disconnect() {}, gain: { setValueAtTime() {}, linearRampToValueAtTime() {} } }; }
        createBufferSource() {
          return {
            connect() {}, disconnect() {},
            start(when, offset) { starts.push({ loop: Boolean(this.loop), offset }); },
            stop() { stops.push(this); },
          };
        }
      };
      w.eval(player);
      await settle();
      assert.equal(sound.getAttribute('aria-pressed'), 'false');
      assert.ok(sound.querySelector('.mute-slash'));
      assert.equal(ctx, undefined);
      if (ringing) {
        w.dispatchEvent(new w.Event('melo-opening-ringing'));
        assert.equal(w.navigator.audioSession.type, 'ambient');
      } else {
        sound.click();
        if (iphone) assert.equal(w.navigator.audioSession.type, 'playback');
      }
      sound.click();
      if (iphone) {
        w.dispatchEvent(new w.Event('melo-opening-ringing'));
        assert.equal(sound.getAttribute('aria-pressed'), 'false');
      }
      w.meloOpeningTracks = { piano: 'AA==', voice: 'AA==' };
      w.document.querySelector('script[src="audio-bank.js"]').dispatchEvent(new w.Event('load'));
      await settle();
      assert.equal(pending.length, 2);
      pending[0]({ duration: 20 });
      pending[1]({ duration: 13.5 });
      await settle();
      assert.deepEqual(starts, []);
      clock = iphone ? 7100 : 1000;
      sound.click();
      if (iphone) assert.equal(w.navigator.audioSession.type, 'playback');
      await settle();
      assert.deepEqual(starts, [{loop:true,offset:0}, {loop:false,offset:0.45}, {loop:false,offset:3.80}, {loop:false,offset:9.00}]);
      ctx.currentTime = 1.5;
      clock += 1500;
      sound.click();
      assert.equal(stops.length, 4);
      clock += 900;
      sound.click();
      await settle();
      assert.deepEqual(starts.slice(4), [{loop:true,offset:1.5}, {loop:false,offset:3.80}, {loop:false,offset:9.00}]);
    } finally { dom.window.close(); }
  });
}

for (const readyBeforeWelcome of [false, true]) {
  test('iPhone hands off at the final voice cue with workspace readiness ' + readyBeforeWelcome, async () => {
    const markup = await readFile(new URL('./opening/index.html', import.meta.url), 'utf8');
    const player = await readFile(new URL('./opening/player.js', import.meta.url), 'utf8');
    const dom = new JSDOM(markup, { url: 'file:///Opening/index.html', runScripts: 'outside-only', pretendToBeVisual: true });
    try {
      const w = dom.window, messages = [], timers = [];
      w.webkit = { messageHandlers: { meloOpening: { postMessage: message => messages.push(message) } } };
      w.matchMedia = () => ({ matches: false, addEventListener() {} });
      w.HTMLImageElement.prototype.decode = async () => {};
      w.setTimeout = (callback, ms) => { timers.push({callback, ms}); return timers.length; };
      w.eval(player);
      await new Promise(resolve => setImmediate(resolve));
      const status = w.document.getElementById('workspace-status');
      w.meloOpeningSetWorkspaceState({ ready: readyBeforeWelcome, label: 'Loading conversations and preferences' });
      assert.equal(status.hidden, true);
      assert.deepEqual(messages, []);
      assert.equal(timers.length, 1);
      assert.equal(timers[0].ms, 10774);
      timers[0].callback();
      if (!readyBeforeWelcome) {
        assert.deepEqual(messages, ['ready']);
        assert.equal(status.hidden, false);
        assert.equal(status.textContent, 'Loading conversations and preferences');
        w.meloOpeningSetWorkspaceState({ ready: false, label: '' });
        assert.equal(status.hidden, true);
        w.meloOpeningSetWorkspaceState({ ready: true, label: '' });
      } else {
        assert.equal(status.hidden, true);
      }
      w.meloOpeningSetWorkspaceState({ ready: true, label: '' });
      assert.deepEqual(messages, ['ready', 'arrive']);
    } finally { dom.window.close(); }
  });
}
