// This fixture asserts Chinese copy explicitly; production defaults follow the device.
import { setLanguage as setFixtureLanguage } from './i18n.js';
setFixtureLanguage('zh-CN');
import { completionResult } from '../shared/agent/completion.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { updateNeuralWorkspace } from './neuralDom.js';
import { createExecutionScene, applyExecutionEvent, finishExecutionScene } from '../src/shared/executionScene.js';
// The panel and the war room import browser paths; point them at the source files.
const fileUrl = path => JSON.stringify(new URL(path, import.meta.url).href);
// Resolve production browser imports against this isolated test document.
async function warRoomModule() {
  let code = (await readFile(new URL('./warRoom.js', import.meta.url), 'utf8'))
    .replace("'./i18n.js'", fileUrl('./i18n.js'))
     .replace("'./taskMap.js'",fileUrl('./taskMap.js'))
    .replace("'./taskSpaceOrbit.js'", fileUrl('./taskSpaceOrbit.js'))
    .replace("'./executionText.js'", fileUrl('./executionText.js'))
    .replace("'/shared/executionScene.js'", fileUrl('../src/shared/executionScene.js'))
    .replace("'/shared/executionBoard.js'", fileUrl('../src/shared/executionBoard.js'))
    .replace("'/shared/warRoom.js'", fileUrl('../src/shared/warRoom.js'));
  return `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
}
async function loadPanel() {
  const source = (await readFile(new URL('./executionPanel.js', import.meta.url), 'utf8'))
    .replace("'./readingDetails.js'", fileUrl('./readingDetails.js'))
    .replace("'./buttonStyles.js'", fileUrl('./buttonStyles.js'))
    .replaceAll("'./i18n.js'", fileUrl('./i18n.js'))
    .replace("'./executionText.js'", fileUrl('./executionText.js'))
    .replace("'/shared/executionScene.js'", fileUrl('../src/shared/executionScene.js'))
    .replace("'./executionDetails.js'", fileUrl('./executionDetails.js'))
    .replace("'/shared/executionBoard.js'", fileUrl('../src/shared/executionBoard.js'))
    .replace("'/shared/warRoom.js'", fileUrl('../src/shared/warRoom.js'))
    .replace("'./warRoom.js'", JSON.stringify(await warRoomModule()));
  // A fresh module per test: the panel keeps module state (its war room) per document.
  return import(`data:text/javascript;base64,${Buffer.from(`${source}\n// load ${++loads}`).toString('base64')}`);
}
let loads = 0;

test('war room keeps the chat markup apart, caps sources at ten, traces its numbers and projects selected images without new execution', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://localhost' });
  const originals = new Map();
  const install = (key, value) => { originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { configurable: true, writable: true, value }); };
  const calls = [];
  install('document', dom.window.document); install('localStorage', dom.window.localStorage);
  install('matchMedia', () => ({ matches: true })); install('setInterval', () => 0);
  install('fetch', async url => { calls.push(url); return { ok: true, json: async () => ({ scenes: [] }) }; });
  t.after(() => { dom.window.close(); for (const [key, descriptor] of originals) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; } });
  const panel = await loadPanel();
  const app = document.querySelector('#app');
  const markup = `<div>${panel.renderExecutionPanel()}</div>`;
  updateNeuralWorkspace(app, markup);
  panel.syncExecutionPanel({ chat: { id: 'chat', messages: [] } });
  await new Promise(resolve => setImmediate(resolve));
  const scene = createExecutionScene({ runId: 'sources', chatId: 'chat', query: 'source test final' });
  applyExecutionEvent(scene, { sources: Array.from({ length: 14 }, (_, i) => ({ url: `https://example.test/source-${i}`, title: `Source ${i}`, appeared: true })) });
  panel.receiveExecutionScene(structuredClone(scene));
  // Layout A: the expanded task space is the war room, mounted once outside the chat markup.
  const room = document.querySelector('#execution-war-room');
  assert.ok(room);
  assert.equal(room.hidden, true, 'a run that only lists sources (no call, assignment or evaluation) does not open the war room by itself');
  document.querySelector('#execution-panel [data-execution-action="toggle"]').click();
  assert.equal(room.hidden, false);
  assert.match(room.querySelector('.war-status [data-war-trace="tokens"]').textContent, /输入 — token/, 'no response has reported usage: unknown, never shown as 0');
  const region = id => { room.querySelector('[data-war-back]')?.click(); room.querySelector(`[data-war-region="${id}"]`).click(); return room.querySelector('[data-cell="detail"]'); };
  const regionRow = id => [...room.querySelectorAll('.war-regions li')].find(li => li.querySelector(`[data-war-region="${id}"]`));
  region('search');
  assert.equal(room.querySelectorAll('a.execution-source').length, 5);
  assert.equal(room.querySelectorAll('a[data-priority="primary"]').length, 5);
  room.querySelector('[data-execution-action="more"]').click();
  assert.equal(room.querySelectorAll('a.execution-source').length, 10);
  assert.equal(room.querySelectorAll('a[data-priority="primary"]').length, 5);
  assert.equal(room.querySelectorAll('a[data-priority="secondary"]').length, 5);
  assert.equal(scene.sources.length, 14);
  room.querySelector('[data-war-back]').click();
  assert.equal(room.querySelectorAll('.war-regions li').length, 5, 'every region is listed, with its own count');
  assert.match(regionRow('compute').textContent, /无调用记录/);
  assert.match(room.querySelector('.war-sources').textContent, /14 条来源/);
  room.querySelector('[data-war-trace="sources"]').click();
  assert.equal(room.querySelectorAll('[data-cell="detail"] .war-trace li').length, 14, 'the number opens exactly the records it counts');
  updateNeuralWorkspace(app, markup);
  assert.equal(document.querySelector('#execution-war-room'), room, 're-rendering the chat leaves the war room and its WebGL alone');
  assert.ok([...room.querySelectorAll('a[href]')].every(a => a.dataset.externalUrl === a.href));

  applyExecutionEvent(scene, { sources: [{ url: 'https://example.test/source-13?utm_source=openai', title: 'source test final', citationUrl: 'https://example.test/source-13?utm_source=openai', citationLabel: 'Final reference' }] });
  applyExecutionEvent(scene, { kind: 'pipeline', id: 'model:1', name: '模型请求', status: 'completed', output: '模型返回完成', api: { reportedModel: 'fixture-model', usage: { input: 1200, output: 80, reasoning: 30 }, durationMs: 1500 } });
  applyExecutionEvent(scene, { kind: 'pipeline', id: 'model:1:summary', module: 'compute', channel: 'reasoning-summary', name: '公开摘要', status: 'completed', output: '核对输入条件\n\n整理证据' });
  finishExecutionScene(scene, { message: { id: 'answer' }, citedUrls: ['https://example.test/source-12', 'https://example.test/source-13?utm_source=openai'] });
  panel.receiveExecutionScene(structuredClone(scene));
  region('search');
  room.querySelector('[data-execution-action="more"]').click();
  assert.equal(room.querySelectorAll('a.execution-source').length, 5);
  assert.equal(room.querySelectorAll('a.execution-source[data-cited="true"]').length, 1, 'a relevant cited page is highlighted; a low-ranking citation does not reserve a slot');
  const finalLink = room.querySelector('a.execution-source[href="https://example.test/source-13?utm_source=openai"]');
  assert.ok(finalLink); assert.equal(finalLink.dataset.externalUrl, finalLink.href);
  assert.match(finalLink.textContent, /回答引用/);
  assert.match(finalLink.title, /未记录页面读取/);

  const bubble = document.createElement('article'); bubble.className = 'message'; bubble.dataset.messageId = 'answer'; document.body.append(bubble);
  panel.syncExecutionPanel({ chat: { id: 'chat', messages: [{ id: 'answer', role: 'assistant', metadata: { runId: 'sources' } }] } });
  region('create');
  assert.match(room.querySelector('.execution-pipeline').textContent, /模型请求/);
  assert.match(room.querySelector('.execution-pipeline').textContent, /本机对话渲染/);
  assert.ok(localStorage.getItem('melo-scene-presented:sources'));
  assert.match(room.querySelector('.execution-pipeline').textContent, /1,200/);
  region('compute');
  assert.match(room.querySelector('.execution-reasoning-records').textContent, /整理证据/);
  const readScroll = new dom.window.WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true });
  room.querySelector('.execution-reasoning-records p').dispatchEvent(readScroll);
  assert.equal(readScroll.defaultPrevented, false, 'scrolling a reading list never zooms the space');
  room.querySelector('.execution-reasoning-records button').click();
  assert.match(room.querySelector('[data-cell="detail"]').textContent, /核对输入条件/);
  room.querySelector('[data-execution-action=close-inspector]').click();
  assert.match(room.querySelector('.war-status [data-war-trace="tokens"]').textContent, /输入 1,200 token/);
  room.querySelector('.war-status [data-war-trace="tokens"]').click();
  assert.match(room.querySelector('[data-cell="detail"] .war-count').textContent, /1 次模型请求 · 共 1,200 token/);
  assert.match(room.querySelector('[data-cell="detail"]').textContent, /历史回看/);
  assert.equal(scene.operations.length, 0, 'rendering and model events do not become fake tool calls');
  const imageScene = createExecutionScene({ runId: 'images', chatId: 'chat', query: '生成三张图片' });
  const artifacts = Array.from({ length: 5 }, (_, i) => ({ id: `img-${i}`, kind: 'image', url: `https://example.test/candidate-${i}.png`, title: `Candidate ${i}` }));
  applyExecutionEvent(imageScene, { artifacts }); finishExecutionScene(imageScene);
  imageScene.selectedImageIds = ['img-0', 'img-4', 'img-2']; panel.receiveExecutionScene(imageScene);
  const message = { role:'assistant', metadata: { runId: 'images' }, content: artifacts.map(a => `![candidate](${a.url})`).join('\n'), attachments: artifacts };
  const userMessage = {role:'user',metadata:{runId:'images'},content:'生成三张图片',attachments:[]};
  assert.equal(panel.selectedMessagePresentation(userMessage),userMessage,'Generated results must never be projected onto the user message');
  const projected = panel.selectedMessagePresentation(message);
  assert.deepEqual(projected.attachments.map(a => a.id), imageScene.selectedImageIds);
  assert.ok(!projected.content.includes('![')); assert.equal(message.attachments.length, 5);
  const limited = createExecutionScene({ runId: 'limit-delivery', chatId: 'chat', query: '当天活动' });
  panel.receiveExecutionScene(structuredClone(limited));
  const completion = completionResult({ goal: '当天活动', reply: '已确认活动，票量尚未核实', terminalReason: 'LIMIT_DELIVERED', locale: 'zh',
    task: { version: 1, limitDelivery: true, limitReason: 'ROUND_LIMIT', deliveryCheck: 'checked', decision: 'partial', requirements: [{ text: '票量', status: 'missing', evidenceIds: [] }] } });
  finishExecutionScene(limited, { message: { id: 'limited-answer', metadata: { completion } } });
  panel.receiveExecutionScene(structuredClone(limited));
  assert.match(document.querySelector('.execution-panel').textContent, /部分完成 · 已达轮数上限/);
  assert.doesNotMatch(document.querySelector('.execution-panel').textContent, /受阻 · 尚无目标完成证据/);
  // The old iPhone sent terminal tool receipts as model stages, even across sync.
  const phone = createExecutionScene({ runId: 'phone-history', chatId: 'chat', query: 'BIGBANG' });
  phone.pipeline = [
    { id: 'web:a', module: 'create', name: '网页 · 打开', status: 'completed', output: '已读取网页' },
    { id: 'web:b', module: 'create', name: '网页 · 截图', status: 'failed', output: '网页加载超时' },
    { id: 'history:excerpts', module: 'compute', name: '早期对话', status: 'completed' },
    { id: 'model:response', module: 'create', name: '模型请求', status: 'completed' }
  ];
  panel.receiveExecutionScene(phone);
  assert.doesNotMatch(region('create').textContent, /网页 ·/);
  region('search');
  assert.equal(room.querySelectorAll('.execution-search-trail button').length, 2);
  room.querySelector('[data-war-back]').click();
  assert.match(room.querySelector('.war-status').textContent, /工具调用 2/);
  assert.match(regionRow('search').textContent, /2 次调用/);
  assert.match(regionRow('tools').textContent, /无调用记录/, 'a page read is counted under 网页检索 only');
  assert.equal(phone.pipeline.length, 4, 'replaying an old receipt leaves the stored record intact');
  finishExecutionScene(phone);
  panel.receiveExecutionScene(phone);
  assert.ok(calls.every(url => String(url).startsWith('/api/chat/scenes?')));
  document.querySelector('#execution-panel [data-execution-action="toggle"]').click();
  assert.equal(room.hidden, true);
  await new Promise(resolve => setImmediate(resolve));
});

// Bug audit 2026-10-18 U4: after a client-side Stop no more scene events
// arrive, so the run stayed `running` and fed the next turn's live steps.
test('U4: cancelLiveScene finishes the run locally and re-reads the chat scenes later', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://localhost' });
  const originals = new Map();
  const install = (key, value) => { originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { configurable: true, writable: true, value }); };
  const calls = [], timers = [];
  install('document', dom.window.document); install('localStorage', dom.window.localStorage);
  install('matchMedia', () => ({ matches: true })); install('setInterval', () => 0);
  install('setTimeout', (fn, delay) => { timers.push({ fn, delay }); return timers.length; });
  install('fetch', async url => { calls.push(String(url)); return { ok: true, json: async () => ({ scenes: [] }) }; });
  t.after(() => { dom.window.close(); for (const [key, descriptor] of originals) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; } });
  const panel = await loadPanel();
  updateNeuralWorkspace(document.querySelector('#app'), `<div>${panel.renderExecutionPanel()}</div>`);
  panel.syncExecutionPanel({ chat: { id: 'chat', messages: [] } });
  await new Promise(resolve => setImmediate(resolve));
  const scene = createExecutionScene({ runId: 'run-stop', chatId: 'chat', query: 'stop me' });
  applyExecutionEvent(scene, { kind: 'operation', id: 'op1', name: 'bash', module: 'tools', status: 'running', command: 'sleep 100' });
  panel.receiveExecutionScene(structuredClone(scene));
  assert.equal(panel.liveSceneFor('chat')?.runId, 'run-stop', 'the running scene is the chat\'s live scene');
  calls.length = 0; timers.length = 0;

  panel.cancelLiveScene('run-stop', { chatId: 'chat' });
  assert.equal(panel.liveSceneFor('chat'), null, 'a cancelled scene is never the live steps of the next turn');
  assert.deepEqual(timers.filter(x => x.delay === 800 || x.delay === 2500).map(x => x.delay), [800, 2500], 'scenes are re-read after 800 ms and once more at 2.5 s');
  for (const timer of timers.filter(x => x.delay === 800 || x.delay === 2500)) timer.fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.filter(url => url.startsWith('/api/chat/scenes?chatId=chat')).length, 2, 'both re-reads hit /api/chat/scenes for the chat');

  // The server's own cancelled scene (same or later sequence) replaces the local one.
  const serverScene = finishExecutionScene(structuredClone(scene), { status: 'cancelled', message: { id: 'trace-1' } });
  panel.receiveExecutionScene(serverScene);
  assert.equal(panel.liveSceneFor('chat'), null);
  // Unknown run ids and finished runs are no-ops apart from the re-read.
  timers.length = 0;
  panel.cancelLiveScene('nope', { chatId: 'chat' });
  assert.equal(timers.length, 2);
  panel.cancelLiveScene(null, { chatId: null });
  assert.equal(timers.length, 2, 'nothing to re-read without a chat');
});

// Layout A (2026-11-06): the user asked that the war room pop up while a reply
// is being worked on. It opens once per run, at the first observable step; a
// plain reply never opens it; a run the user closed stays closed; at the end
// it hands back to the chat unless the user has touched it.
test('the war room opens only by user action and always yields to approvals', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://localhost' });
  const originals = new Map();
  const install = (key, value) => { originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { configurable: true, writable: true, value }); };
  const timers = [];
  install('document', dom.window.document); install('localStorage', dom.window.localStorage);
  install('matchMedia', () => ({ matches: true })); install('setInterval', () => 0);
  install('setTimeout', (fn, delay) => { timers.push({ fn, delay }); return timers.length; }); install('clearTimeout', id => { if (timers[id - 1]) timers[id - 1].cleared = true; });
  install('fetch', async () => ({ ok: true, json: async () => ({ scenes: [] }) }));
  t.after(() => { dom.window.close(); for (const [key, descriptor] of originals) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; } });
  const panel = await loadPanel();
  updateNeuralWorkspace(document.querySelector('#app'), `<div>${panel.renderExecutionPanel()}</div>`);
  panel.syncExecutionPanel({ chat: { id: 'chat', messages: [] } });
  await new Promise(resolve => setImmediate(resolve));
  const room = document.querySelector('#execution-war-room');
  const open = () => document.querySelector('#execution-panel [data-execution-action="toggle"]').click();
  const collapse = () => { for (const timer of timers.filter(x => x.delay === 2600 && !x.cleared)) { timer.cleared = true; timer.fn(); } };

  const plain = createExecutionScene({ runId: 'plain', chatId: 'chat', query: '你好' });
  applyExecutionEvent(plain, { kind: 'pipeline', id: 'reply:render', name: '回答', status: 'running' });
  panel.receiveExecutionScene(structuredClone(plain));
  assert.equal(room.hidden, true, 'a plain reply never opens the war room');

  const run = createExecutionScene({ runId: 'work', chatId: 'chat', query: '查一下' });
  panel.receiveExecutionScene(structuredClone(run));
  assert.equal(room.hidden, true, 'nothing observable yet');
  applyExecutionEvent(run, { kind: 'operation', id: 'search', module: 'search', name: 'web_search', status: 'running', query: 'q' });
  panel.receiveExecutionScene(structuredClone(run));
  assert.equal(room.hidden, true, 'a tool call stays in chat');
  open();
  assert.equal(document.documentElement.dataset.warRoom, 'true');
  finishExecutionScene(run, { message: { id: 'answer-1' } });
  panel.receiveExecutionScene(structuredClone(run));
  collapse();
  assert.equal(room.hidden, false, 'manual inspection stays open at completion');
  room.querySelector('[data-war-close]').click();

  const closed = createExecutionScene({ runId: 'closed', chatId: 'chat', query: '再查' });
  applyExecutionEvent(closed, { kind: 'pipeline', id: 'internal:1', name: '检索成员', role: 'research', status: 'running' });
  panel.receiveExecutionScene(structuredClone(closed));
  assert.equal(room.hidden, true);
  open();
  room.querySelector('[data-war-close]').click();
  assert.equal(room.hidden, true);
  applyExecutionEvent(closed, { kind: 'operation', id: 'job-1:search', module: 'search', name: 'web_search', status: 'running' });
  panel.receiveExecutionScene(structuredClone(closed));
  assert.equal(room.hidden, true, 'a run the user closed is not opened again by itself');
  finishExecutionScene(closed, { message: { id: 'answer-2' } });
  panel.receiveExecutionScene(structuredClone(closed));

  const touched = createExecutionScene({ runId: 'touched', chatId: 'chat', query: '第三次' });
  applyExecutionEvent(touched, { kind: 'pipeline', id: 'task-evaluation:1', name: '评估', status: 'completed', output: '发现 0' });
  panel.receiveExecutionScene(structuredClone(touched));
  assert.equal(room.hidden, true);
  open();
  const now = room.querySelector('.war-now').textContent;
  assert.match(now, /评估 · 主 Agent · 发现 0$/, `the phase names the step once; the line adds who and what: ${now}`);
  room.querySelector('[data-war-trace="calls"]').click();
  finishExecutionScene(touched, { message: { id: 'answer-3' } });
  panel.receiveExecutionScene(structuredClone(touched));
  collapse();
  assert.equal(room.hidden, false, 'once the user has used the war room it stays until they leave');
  room.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(room.hidden, false, 'Escape first leaves the detail');
  // A prompt that needs the user (a call held for permission) is never covered:
  // the war room steps aside, keeps the user's place in the composer, and comes
  // back once the prompt is answered. Stepping aside is not a dismissal.
  room.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(room.hidden, true, 'then closes the war room');
  const composer = document.createElement('textarea'); document.body.append(composer); composer.focus();
  const held = createExecutionScene({ runId: 'held', chatId: 'chat', query: '改文件' });
  applyExecutionEvent(held, { kind: 'operation', id: 'read', module: 'files', name: 'file_read', status: 'running' });
  panel.receiveExecutionScene(structuredClone(held));
  assert.equal(room.hidden, true);
  assert.equal(document.activeElement, composer);
  open();
  applyExecutionEvent(held, { kind: 'operation', id: 'write', module: 'files', name: 'file_write', status: 'waiting' });
  panel.receiveExecutionScene(structuredClone(held));
  assert.equal(room.hidden, true, 'the war room steps aside for the permission prompt');
  applyExecutionEvent(held, { kind: 'operation', id: 'write', module: 'files', name: 'file_write', status: 'running' });
  panel.receiveExecutionScene(structuredClone(held));
  assert.equal(room.hidden, true);
  open();
  // The same for a prompt the chat shows on its own (file safety, capability, task scope): it carries data-request-id.
  const prompt = document.createElement('button'); prompt.dataset.requestId = 'req-1'; document.body.append(prompt);
  applyExecutionEvent(held, { kind: 'operation', id: 'write', module: 'files', name: 'file_write', status: 'running', input: 'b.txt' });
  panel.receiveExecutionScene(structuredClone(held));
  assert.equal(room.hidden, true, 'a chat prompt waiting for an answer is never covered');
  document.querySelector('#execution-panel [data-execution-action="toggle"]').click();
  assert.equal(room.hidden, true); assert.equal(document.activeElement, prompt, 'opening by hand first takes the user to the prompt');
  prompt.remove();
  applyExecutionEvent(held, { kind: 'operation', id: 'write', module: 'files', name: 'file_write', status: 'completed' });
  panel.receiveExecutionScene(structuredClone(held));
  assert.equal(room.hidden, true, 'answering a prompt stays in chat');
});

test('the gate, rail and log say how the run actually ended, and counts past the snapshot caps stay the evaluator totals', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://localhost' });
  const originals = new Map();
  const install = (key, value) => { originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { configurable: true, writable: true, value }); };
  install('document', dom.window.document); install('localStorage', dom.window.localStorage);
  install('matchMedia', () => ({ matches: true })); install('setInterval', () => 0); install('setTimeout', () => 0); install('clearTimeout', () => {});
  install('fetch', async () => ({ ok: true, json: async () => ({ scenes: [] }) }));
  t.after(() => { dom.window.close(); for (const [key, descriptor] of originals) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; } });
  const panel = await loadPanel();
  updateNeuralWorkspace(document.querySelector('#app'), `<div>${panel.renderExecutionPanel()}</div>`);
  panel.syncExecutionPanel({ chat: { id: 'chat', messages: [] } });
  await new Promise(resolve => setImmediate(resolve));
  const room = document.querySelector('#execution-war-room');
  // 40 candidates: 30 qualified, 10 excluded; the snapshot carries the first 24.
  const evaluation = { v: 1, update: 3, ok: true, closed: false,
    policy: { maxScore: 100, primaryScore: 80, alternativeScore: 65, evidenceScore: 60, primaryCount: 3, alternatives: 3, checkpoint: { milliseconds: 180000, calls: 20 }, memberCalls: 6 },
    contract: { revision: 1, category: 'events', unit: 'events', mode: 'standard', target: { minimum: 30, maximum: 40 }, explicit: null, constraints: [], requiredFields: ['name', 'startsAt'], coverage: [{ tag: 'music', covered: true }] },
    summary: { discovered: 40, read: 30, verified: 30, recommended: 1, alternatives: 0, excluded: 10, stop: 'ready_for_review', nextBatch: 0, diminishing: false, adjusted: false, checkpoint: false, gaps: [], gapCount: 0, omitted: 16 },
    candidates: Array.from({ length: 24 }, (_, i) => ({ key: `e${i}`, name: `Event ${i}`, status: 'verified', tier: i ? 'eligible' : 'primary', total: 90 - i, evidence: 70, match: 30, diversity: 8, reason: '',
      fields: { name: 'verified', startsAt: 'verified' }, conflicts: 0, excludeReason: '', tags: [] })),
    resource: { elapsedMs: 1000, toolCalls: 2, inputTokens: 100 } };
  const run = id => { const scene = createExecutionScene({ runId: id, chatId: 'chat', query: 'events' }); applyExecutionEvent(scene, { kind: 'pipeline', id: 'task-evaluation:1', module: 'compute', name: '评估', status: 'completed', evaluation }); return scene; };
  const gateState = () => room.querySelector('.war-gate-state');
  const live = run('ended-failed');
  panel.receiveExecutionScene(structuredClone(live));
  document.querySelector('#execution-panel [data-execution-action="toggle"]').click();
  assert.equal(room.hidden, false);
  assert.equal(gateState().dataset.state, 'ready'); assert.equal(gateState().textContent, '可进入核验');
  assert.deepEqual([...room.querySelectorAll('.war-gate li .war-num')].map(n => n.textContent.replace(' ✓', '')), ['30 / 30', '1', '1 / 1', '0'], 'counted from the evaluator totals, not the 24 rows carried');
  const ledger = room.querySelector('.war-ledger').textContent;
  assert.match(ledger, /发现\s*40/); assert.match(ledger, /合格\s*30/); assert.match(ledger, /排除\s*10/);
  assert.match(room.querySelector('[data-cell="heat"] .war-omitted').textContent, /表中列出 24 条，另有 16 条未随快照记录/);
  room.querySelector('[data-war-trace="gate:count"]').click();
  assert.match(room.querySelector('[data-cell="detail"] .war-count').textContent, /30 条记录/);
  assert.equal(room.querySelectorAll('[data-cell="detail"] .war-trace > li').length, 24);
  assert.match(room.querySelector('[data-cell="detail"] .war-omitted').textContent, /另有 6 条未随快照记录/);
  room.querySelector('[data-war-back]').click();
  // The evaluator was ready; the run then failed. Nothing may say it was verified or delivered.
  finishExecutionScene(live, { status: 'failed', message: { id: 'answer-failed' } });
  panel.receiveExecutionScene(structuredClone(live));
  assert.equal(gateState().dataset.state, 'failed'); assert.equal(gateState().textContent, '任务失败');
  assert.match(room.querySelector('.war-rail li[data-phase="deliver"]').textContent, /失败/);
  assert.equal(room.querySelector('.war-log li[data-verb="deliver"] b').textContent, '失败');
  assert.doesNotMatch(room.textContent, /已核验|已交付/);
  // Only a completion receipt can say delivered, and only its goal state can say verified.
  for (const [id, receipt, state, text, end] of [
    ['ended-verified', { outcome: 'completed', goalState: 'supported' }, 'delivered-verified', '已核验 · 已交付', '交付'],
    ['ended-partial', { outcome: 'partial', goalState: 'unverified' }, 'partial', '部分完成 · 未全部交付', '部分交付'],
    ['ended-bare', null, 'ended', '已结束 · 没有完成回执', '结束']]) {
    const scene = run(id);
    finishExecutionScene(scene, { status: 'completed', message: receipt ? { id: `answer-${id}`, metadata: { completion: receipt } } : { id: `answer-${id}` } });
    panel.receiveExecutionScene(structuredClone(scene));
    panel.openExecutionRun?.(id);
    const select = room.querySelector('[data-execution-history]');
    if (select && select.value !== id) { select.value = id; select.dispatchEvent(new dom.window.Event('change', { bubbles: true })); }
    assert.equal(gateState().dataset.state, state, id); assert.equal(gateState().textContent, text, id);
    assert.match(room.querySelector('.war-rail li[data-phase="deliver"]').textContent, new RegExp(end), id);
  }
});

test('candidate evidence appears immediately and stays with its run; coverage counts candidates in play; an older iPhone dispatch shows its task', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://localhost' });
  const originals = new Map();
  const install = (key, value) => { originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { configurable: true, writable: true, value }); };
  const timers = [];
  install('document', dom.window.document); install('localStorage', dom.window.localStorage);
  install('matchMedia', () => ({ matches: false })); install('setInterval', () => 0); install('clearInterval', () => {});
  install('setTimeout', (fn, delay) => { timers.push({ fn, delay }); return timers.length; }); install('clearTimeout', id => { if (timers[id - 1]) timers[id - 1].cleared = true; });
  install('fetch', async () => ({ ok: true, json: async () => ({ scenes: [] }) }));
  t.after(() => { dom.window.close(); for (const [key, descriptor] of originals) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; } });
  const panel = await loadPanel();
  updateNeuralWorkspace(document.querySelector('#app'), `<div>${panel.renderExecutionPanel()}</div>`);
  panel.syncExecutionPanel({ chat: { id: 'chat', messages: [] } });
  await new Promise(resolve => setImmediate(resolve));
  const room = document.querySelector('#execution-war-room');
  const settle = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)); };
  const fire = () => { for (const timer of timers.filter(x => !x.cleared && x.delay >= 450)) { timer.cleared = true; timer.fn(); } };
  const row = (key, tier, fields) => ({ key, name: key.toUpperCase(), status: 'verified', tier, total: 70, evidence: 70, match: 30, diversity: 8, reason: '', fields, conflicts: 0, excludeReason: tier === 'excluded' ? 'paid' : '', tags: [] });
  const evaluation = candidates => ({ v: 1, update: candidates.length, ok: true, closed: false,
    policy: { maxScore: 100, primaryScore: 80, alternativeScore: 65, evidenceScore: 60, primaryCount: 3, alternatives: 3, checkpoint: { milliseconds: 180000, calls: 20 }, memberCalls: 6 },
    contract: { revision: 1, category: 'events', unit: 'events', mode: 'standard', target: { minimum: 3, maximum: 5 }, explicit: null, constraints: [], requiredFields: ['name', 'place'], coverage: [] },
    summary: { discovered: candidates.length, read: candidates.length, verified: candidates.filter(r => r.tier === 'eligible').length, recommended: 0, alternatives: 0, excluded: candidates.filter(r => r.tier === 'excluded').length, stop: 'continue', nextBatch: 3, diminishing: false, adjusted: false, checkpoint: false, gaps: [], gapCount: 0, omitted: 0 },
    candidates, resource: { elapsedMs: 1000, toolCalls: 1, inputTokens: 10 } });
  const both = { name: 'verified', place: 'verified' };
  const live = (id, candidates) => { const scene = createExecutionScene({ runId: id, chatId: 'chat', query: 'events' }); applyExecutionEvent(scene, { kind: 'pipeline', id: 'task-evaluation:1', module: 'compute', name: '评估', status: 'completed', evaluation: evaluation(candidates) }); return scene; };
  const admit = (scene, candidates) => applyExecutionEvent(scene, { kind: 'pipeline', id: 'task-evaluation:2', module: 'compute', name: '评估', status: 'completed', evaluation: evaluation(candidates) });

  // Run A admits a candidate; before its flight starts the user moves to run B.
  const a = live('run-a', [row('a0', 'eligible', both)]);
  panel.receiveExecutionScene(structuredClone(a)); await settle();
  document.querySelector('#execution-panel [data-execution-action="toggle"]').click();
  assert.equal(room.hidden, false); assert.equal(room.dataset.run, 'run-a');
  admit(a, [row('a0', 'eligible', both), row('a1', 'eligible', both)]); panel.receiveExecutionScene(structuredClone(a));
  assert.ok(room.querySelector('[data-row-key="cand:a1"]'));
  panel.receiveExecutionScene(structuredClone(live('run-b', [row('b0', 'eligible', both)]))); await settle();
  assert.equal(room.dataset.run, 'run-b');
  fire();
  assert.equal(room.querySelector('[data-row-key="cand:a1"]'), null);
  // Closed while a flight waited, then reopened: the row was shown at closing; nothing flies afterwards.
  const c = live('run-c', [row('c0', 'eligible', both)]);
  panel.receiveExecutionScene(structuredClone(c)); await settle();
  admit(c, [row('c0', 'eligible', both), row('c1', 'eligible', both)]); panel.receiveExecutionScene(structuredClone(c));
  room.querySelector('[data-war-close]').click(); assert.equal(room.hidden, true);
  document.querySelector('#execution-panel [data-execution-action="toggle"]').click(); assert.equal(room.hidden, false);
  fire();
  assert.equal(document.querySelectorAll('.war-chip').length, 0, 'no stale flight after reopening');
  assert.ok(room.querySelector('[data-row-key="cand:c1"]'), 'the admitted row is shown');

  // Coverage over candidates in play: a pending candidate without a place keeps 地点 below 100%.
  const d = live('run-d', [row('q', 'eligible', both), row('p', 'pending', { name: 'verified', place: 'missing' }), row('x', 'excluded', both)]);
  // An iPhone record from before 2026-11-06: the running member's task sits in output.
  applyExecutionEvent(d, { kind: 'pipeline', id: 'internal:1', name: '资料读取成员', role: 'lookup', status: 'running', output: '读取两家官方页面' });
  panel.receiveExecutionScene(structuredClone(d)); await settle();
  assert.equal(room.dataset.run, 'run-d');
  const fields = room.querySelector('[data-cell="coverage"] .war-fields').textContent;
  assert.match(fields, /地点\s*50%/); assert.match(fields, /名称\s*100%/);
  assert.match(room.querySelector('[data-cell="dispatch"]').textContent, /读取两家官方页面/, 'the dispatch card shows the member\'s task');
  room.querySelector('[data-war-trace="field:place"]').click();
  assert.match(room.querySelector('[data-cell="detail"] .war-count').textContent, /2 条记录/);
  assert.match(room.querySelector('[data-cell="detail"]').textContent, /已核实 1 \/ 2/);
});

test('without Canvas a board run opens every region and source; still mode receives new records', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://localhost' });
  const originals = new Map();
  const install = (key, value) => { originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { configurable: true, writable: true, value }); };
  const timers = [], motion = []; let reducedNow = false;
  install('document', dom.window.document); install('localStorage', dom.window.localStorage);
  install('matchMedia', () => ({ get matches() { return reducedNow; }, addEventListener: (type, fn) => motion.push(fn) }));
  install('setInterval', () => 0); install('clearInterval', () => {});
  install('setTimeout', (fn, delay) => { timers.push({ fn, delay }); return timers.length; }); install('clearTimeout', id => { if (timers[id - 1]) timers[id - 1].cleared = true; });
  install('fetch', async () => ({ ok: true, json: async () => ({ scenes: [] }) }));
  t.after(() => { dom.window.close(); for (const [key, descriptor] of originals) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; } });
  const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };
  const fire = () => { for (const timer of timers.filter(x => !x.cleared && x.delay >= 450)) { timer.cleared = true; timer.fn(); } };
  const row = key => ({ key, name: key.toUpperCase(), status: 'verified', tier: 'eligible', total: 70, evidence: 70, match: 30, diversity: 8, reason: '', fields: { name: 'verified' }, conflicts: 0, excludeReason: '', tags: [] });
  const evaluation = candidates => ({ v: 1, update: candidates.length, ok: true, closed: false,
    policy: { maxScore: 100, primaryScore: 80, alternativeScore: 65, evidenceScore: 60, primaryCount: 3, alternatives: 3, checkpoint: { milliseconds: 180000, calls: 20 }, memberCalls: 6 },
    contract: { revision: 1, category: 'events', unit: 'events', mode: 'standard', target: { minimum: 3, maximum: 5 }, explicit: null, constraints: [], requiredFields: ['name'], coverage: [] },
    summary: { discovered: candidates.length, read: candidates.length, verified: candidates.length, recommended: 0, alternatives: 0, excluded: 0, stop: 'continue', nextBatch: 3, diminishing: false, adjusted: false, checkpoint: false, gaps: [], gapCount: 0, omitted: 0 },
    candidates, resource: { elapsedMs: 1000, toolCalls: 1, inputTokens: 10 } });
  const live = (id, candidates) => { const scene = createExecutionScene({ runId: id, chatId: 'chat', query: 'events' }); applyExecutionEvent(scene, { kind: 'pipeline', id: 'task-evaluation:1', module: 'compute', name: '评估', status: 'completed', evaluation: evaluation(candidates) }); return scene; };
  const admit = (scene, candidates) => applyExecutionEvent(scene, { kind: 'pipeline', id: 'task-evaluation:2', module: 'compute', name: '评估', status: 'completed', evaluation: evaluation(candidates) });

  // 1. No renderer (jsdom has no WebGL): a board run still reaches every region and its details.
  {
    const panel = await loadPanel();
    updateNeuralWorkspace(document.querySelector('#app'), `<div>${panel.renderExecutionPanel()}</div>`);
    panel.syncExecutionPanel({ chat: { id: 'chat', messages: [] } });
    await new Promise(resolve => setImmediate(resolve));
    const scene = live('board-fallback', [row('e0')]);
    applyExecutionEvent(scene, { kind: 'operation', id: 'web', module: 'search', name: 'web_search', status: 'completed', query: 'melbourne events' });
    applyExecutionEvent(scene, { sources: [{ url: 'https://whatson.example/twilight', title: 'Twilight Sessions', appeared: true }] });
    panel.receiveExecutionScene(structuredClone(scene)); await settle();
    const room = document.querySelector('#execution-war-room');
    document.querySelector('#execution-panel [data-execution-action="toggle"]').click();
    await settle();
    assert.equal(room.hidden, false); assert.equal(room.querySelector('.war-portrait').dataset.mode, 'portrait');
    assert.equal(room.querySelector('.war-band').dataset.mode, 'board');
    const entries = [...room.querySelectorAll('[data-cell="regions"] [data-war-region]')].map(el => el.dataset.warRegion);
    assert.deepEqual(entries.slice().sort(), ['compute', 'create', 'files', 'search', 'tools'], 'five region entries on the stage');
    room.querySelector('[data-cell="regions"] [data-war-region="search"]').click();
    assert.match(room.querySelector('[data-cell="detail"]').textContent, /Twilight Sessions|whatson\.example/, 'the region details (its sources) open without WebGL');
    room.querySelector('[data-war-back]').click();
    panel.syncExecutionPanel({chat:{id:'chat',messages:[]},still:true});
    assert.equal(room.querySelector('.war-portrait').dataset.playing,'false');
    admit(scene, [row('e0'),row('e1')]); panel.receiveExecutionScene(structuredClone(scene));
    assert.ok(room.querySelector('[data-row-key="cand:e1"]'));
  }
});

test('latest steps, chronological records and the bound answer advance independently', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://localhost' });
  const originals = new Map();
  const install = (key, value) => { originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { configurable: true, writable: true, value }); };
  const timers = [];
  install('document', dom.window.document); install('localStorage', dom.window.localStorage);
  install('matchMedia', () => ({ matches: false, addEventListener() {} })); install('setInterval', () => 0); install('clearInterval', () => {});
  install('setTimeout', (fn, delay) => { timers.push({ fn, delay }); return timers.length; }); install('clearTimeout', id => { if (timers[id - 1]) timers[id - 1].cleared = true; });
  install('fetch', async () => ({ ok: true, json: async () => ({ scenes: [] }) }));
  t.after(() => { dom.window.close(); for (const [key, descriptor] of originals) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; } });
  const panel = await loadPanel();
  updateNeuralWorkspace(document.querySelector('#app'), `<div>${panel.renderExecutionPanel()}</div>`);
  panel.syncExecutionPanel({ chat: { id: 'chat', messages: [] } });
  await new Promise(resolve => setImmediate(resolve));
  const settle = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)); };
  const room = document.querySelector('#execution-war-room');
  const scene = createExecutionScene({ runId: 'lead-core', chatId: 'chat', query: 'q' });
  applyExecutionEvent(scene, { kind: 'pipeline', id: 'internal:1', name: '检索成员', role: 'research', status: 'running', input: '找资料' });
  applyExecutionEvent(scene, { kind: 'operation', id: 'web:job-1:call_a', module: 'search', name: '网页 · 打开', status: 'running', input: 'https://example.org/a' });
  applyExecutionEvent(scene, { kind: 'operation', id: 'lead-calc', module: 'compute', name: 'calculator', status: 'running', expression: '2 + 2' });
  panel.receiveExecutionScene(structuredClone(scene)); await settle();
  document.querySelector('#execution-panel [data-execution-action="toggle"]').click();
  await settle();
  assert.equal(room.hidden, false);
  for (const timer of timers.filter(x => !x.cleared && x.delay === 0)) { timer.cleared = true; timer.fn(); }
  // Both calls finish: the member's waits for its spider's chip; the lead's rises from the core.
  applyExecutionEvent(scene, { kind: 'operation', id: 'web:job-1:call_a', status: 'completed', resultSummary: '已读取网页' });
  applyExecutionEvent(scene, { kind: 'operation', id: 'lead-calc', status: 'completed', result: '4' });
  panel.receiveExecutionScene(structuredClone(scene));
  assert.equal(room.querySelector('[data-row-key="op:web:job-1:call_a"]').dataset.status, 'completed');
  assert.equal(room.querySelector('[data-row-key="op:lead-calc"]').dataset.status, 'completed');
  assert.equal(room.querySelectorAll('.war-recent button').length, 3);
  room.querySelector('[data-war-trace="calls"]').click();
  assert.ok(room.querySelector('[data-cell="detail"]'));
  room.querySelector('[data-war-back]').click();
  assert.equal(room.querySelector('[data-cell="detail"]'), null);
  panel.syncExecutionPanel({chat: {id:'chat',messages:[
    {id:'a', role:'assistant',content:'<b>4</b>'},
    {id:'b', role:'assistant',content:'from a different run'}]}});
  applyExecutionEvent(scene, {kind:'pipeline',id:'reply:render',name:'本机聊天渲染',status:'completed',at:'2027-01-01T12:00:00Z'});
  finishExecutionScene(scene, {status:'completed',message:{id:'a'}});
  panel.receiveExecutionScene(structuredClone(scene));
  assert.equal(room.querySelector('.war-result').hidden,false);
  assert.equal(room.querySelector('.war-answer').textContent,'<b>4</b>');
  assert.equal(room.querySelector('.war-answer b'),null);
  panel.syncExecutionPanel({chat: {id:'chat',messages:[
    {id:'a',role:'assistant',content:'wrong run',metadata:{runId:'other'}},
    {id:'replacement',role:'assistant',content:'same run',metadata:{runId:scene.runId}}]}});
  assert.equal(room.querySelector('.war-answer').textContent,'same run');
  panel.syncExecutionPanel({chat: {id:'chat',messages:[{id:'a',role:'assistant',content:'wrong run',metadata:{runId:'other'}}]}});
  assert.doesNotMatch(room.querySelector('.war-answer').textContent,/wrong run/);
  assert.equal(room.querySelector('.war-log li:last-child').dataset.verb,'deliver');
  assert.equal(room.querySelector('.war-recent [data-war-record="reply:render"], .war-log [data-war-record="reply:render"]'),null);
  assert.equal(room.querySelector('.war-portrait').dataset.playing,'true', 'the visible portrait keeps moving after delivery');
});

// Agent audit 2026-11-10: the task space printed what the record holds: the
// English fallback of a stage name, the reason code of a stop, "未通过" for a
// call that was never allowed to run, "已中断" for a member that handed back
// on its own, and "N 次调用 · 上限 M 轮" as if calls were counted against rounds.
test('the task space names stages, reasons, refused calls and member hand-offs in the interface language', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://localhost' });
  const originals = new Map();
  const install = (key, value) => { originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { configurable: true, writable: true, value }); };
  install('document', dom.window.document); install('localStorage', dom.window.localStorage);
  install('matchMedia', () => ({ matches: true })); install('setInterval', () => 0); install('setTimeout', () => 0); install('clearTimeout', () => {});
  install('fetch', async () => ({ ok: true, json: async () => ({ scenes: [] }) }));
  t.after(() => { dom.window.close(); for (const [key, descriptor] of originals) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; } });
  const panel = await loadPanel();
  updateNeuralWorkspace(document.querySelector('#app'), `<div>${panel.renderExecutionPanel()}</div>`);
  panel.syncExecutionPanel({ chat: { id: 'chat', messages: [] } });
  await new Promise(resolve => setImmediate(resolve));
  const room = document.querySelector('#execution-war-room');
  const scene = createExecutionScene({ runId: 'names', requestId: 'q', chatId: 'chat', startedAt: '2026-11-10T00:00:00.000Z' });
  const at = second => `2026-11-10T00:00:${String(second).padStart(2, '0')}.000Z`;
  const member = (index, fields, second) => applyExecutionEvent(scene, { kind: 'pipeline', id: `internal:${index}`, module: 'compute', name: '检索成员', role: 'research', limits: { rounds: 6 }, ...fields, at: at(second) });
  member(1, { status: 'running', input: '查场次' }, 1); member(2, { status: 'running', input: '查天气' }, 1); member(3, { status: 'running', input: '查路线' }, 1);
  applyExecutionEvent(scene, { kind: 'operation', id: 'job-1:search', name: 'web_search', module: 'search', status: 'completed', query: 'tour dates', at: at(2) });
  applyExecutionEvent(scene, { kind: 'operation', id: 'job-1:read', name: 'fetch_url', module: 'search', status: 'failed', errorCode: 'PERMISSION_DENIED', input: 'url: https://example.com', at: at(3) });
  member(1, { status: 'completed', output: 'Found the date.', handoffStatus: 'observed' }, 4);
  member(2, { status: 'interrupted', output: 'Nothing readable.', handoffStatus: 'unverified' }, 5);
  member(3, { status: 'interrupted', output: 'Round limit.', handoffStatus: 'partial' }, 6);
  member(4, { status: 'interrupted', output: 'Lead budget reserve reached; member not started.' }, 7);
  applyExecutionEvent(scene, { kind: 'pipeline', id: 'goal-check:1', module: 'compute', messageId: 'stage.delivery', status: 'failed', output: 'GOAL_CHECK_UNAVAILABLE', at: at(8) });
  applyExecutionEvent(scene, { kind: 'pipeline', id: 'core:stop', module: 'compute', messageId: 'stage.stopped', status: 'failed', output: 'REPEATED_TOOL_FAILURE', at: at(9) });
  applyExecutionEvent(scene, { kind: 'pipeline', id: 'limit:delivery', module: 'compute', messageId: 'stage.delivery', status: 'completed', output: 'LIMIT_DELIVERED', at: at(10) });
  panel.receiveExecutionScene(structuredClone(scene));
  document.querySelector('#execution-panel [data-execution-action="toggle"]').click();
  assert.equal(room.hidden, false, 'manual view shows member details');
  // Members: what each hand-off recorded; a scene without the record keeps the stage state.
  const members = [...room.querySelectorAll('.war-dispatch li')].map(li => li.querySelector('small').textContent);
  assert.deepEqual(members, ['已交回', '已交回 · 没有核实到内容', '没做完 · 已交回', '已中断']);
  const ticks = room.querySelector('.war-dispatch li .war-ticks').textContent;
  assert.match(ticks, /已调用 2 次（成员最多做 6 轮）/); assert.doesNotMatch(ticks, /上限 6 轮/);
  // Log: the stop and the two delivery rows say why in words.
  const log = room.querySelector('.war-log').textContent;
  assert.match(log, /工具连续几轮失败/); assert.match(log, /已按上限整理并交付/); assert.match(log, /核验没有返回结果/);
  assert.doesNotMatch(log, /REPEATED_TOOL_FAILURE|LIMIT_DELIVERED|GOAL_CHECK_UNAVAILABLE/);
  // The member's calls: the refused one is not a failed tool.
  room.querySelector('[data-war-trace="member:1"]').click();
  const calls = [...room.querySelectorAll('.war-trace li')].map(li => li.querySelector('small').textContent);
  assert.deepEqual(calls, ['完成', '未获许可，没有执行']);
  room.querySelector('[data-war-back]').click();
  // The records of the compute region: stages by their names and outputs in Chinese.
  // (No WebGL here: once the renderer has failed to load, the stage lists the five regions itself.)
  for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
  room.querySelector('[data-cell="regions"] [data-war-trace="region:compute"]').click();
  const stages = [...room.querySelectorAll('.war-trace li')].map(li => `${li.querySelector('b').textContent}｜${li.querySelector('em').textContent}`);
  assert.equal(stages.includes('执行已停止｜工具连续几轮失败'), true, stages.join(' / '));
  assert.equal(stages.includes('整理已确认的内容｜已按上限整理并交付'), true, stages.join(' / '));
  assert.equal(stages.includes('核对任务交付｜核验没有返回结果'), true, stages.join(' / '));
  assert.equal(stages.some(row => /Checking task delivery|Execution stopped/.test(row)), false, 'no English fallback');
  // Its execution detail: the title names the call and says what happened to it.
  room.querySelector('[data-war-back]').click();
  room.querySelector('[data-war-trace="member:1"]').click();
  [...room.querySelectorAll('.war-trace [data-war-record]')].at(-1).click();
  const detail = room.querySelector('[data-cell="detail"] .war-body').textContent;
  assert.match(detail, /读取网页 · 未获许可，没有执行/);
});

test('image retry requires a fresh server projection and only consumes the current run once', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url:'http://localhost' });
  const originals = new Map();
  const install = (key,value) => {
    originals.set(key,Object.getOwnPropertyDescriptor(globalThis,key));
    Object.defineProperty(globalThis,key,{configurable:true,writable:true,value});
  };
  t.after(()=>{
    dom.window.close();
    for(const [key,descriptor] of originals) {
      if(descriptor) Object.defineProperty(globalThis,key,descriptor);
      else delete globalThis[key];
    }
  });
  let fresh;
  const sent=[];
  install('document',dom.window.document); install('localStorage',dom.window.localStorage);
  install('matchMedia',()=>({matches:true})); install('setInterval',()=>0);
  install('fetch',async()=>({ok:true,json:async()=>({scenes:fresh?[structuredClone(fresh)]:[]})}));
  const panel=await loadPanel();
  document.querySelector('#app').innerHTML=panel.renderExecutionPanel();
  panel.syncExecutionPanel({chat:{id:'chat',messages:[]},onImageRetry:args=>{sent.push(args);fresh.imageRetryCount=0;}});
  await new Promise(resolve=>setImmediate(resolve));
  const scene=createExecutionScene({runId:'run',chatId:'chat',query:'test'});
  applyExecutionEvent(scene,{kind:'image-task',task:{action:'edit',count:1}});
  applyExecutionEvent(scene,{kind:'operation',id:'item',module:'create',name:'image_edit',status:'failed'});
  panel.receiveExecutionScene(structuredClone(scene));
  finishExecutionScene(scene);
  panel.receiveExecutionScene(structuredClone(scene));
  document.querySelector('[data-execution-action="toggle"]').click();
  document.querySelector('[data-war-region="create"]').click();
  const button=()=>document.querySelector('[data-execution-action="retry-images"]');
  assert.equal(button(),null,'old display count alone cannot retry');
  fresh={...scene,imageRetryCount:1};
  panel.receiveExecutionScene(structuredClone(fresh));
  const old=button();
  assert.ok(old);
  fresh.imageRetryCount=0;
  old.click();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(sent.length,0,'a second window claimed this run');
  assert.equal(button(),null);
  fresh.imageRetryCount=1;
  panel.receiveExecutionScene(structuredClone(fresh));
  const live=button();
  live.click();live.click();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(sent.length,1);
  assert.equal(sent[0].task.retryOf,'run');
  assert.equal(sent[0].task.count,1);
  assert.equal(button(),null);
});
