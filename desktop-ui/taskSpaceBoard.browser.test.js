// Exercise the production task workspace against persisted receipts and live updates.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { launchTestChrome } from '../src/testSupport/testChrome.js';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createExecutionRecorder } from '../src/services/chat/executionScenes.js';
import { createExecutionScene, applyExecutionEvent, finishExecutionScene } from '../src/shared/executionScene.js';
import { updateTaskEvaluation, taskEvaluationSnapshot } from '../shared/agent/taskEvaluation.js';
import { deliveryGate } from '../src/shared/warRoom.js';

const goal = 'Find weekend music or outdoor events in Melbourne for two people';
const observations = [
  { id: 'job-1:r1', name: 'fetch_url', ok: true, executed: true, reading: 'extracted', url: 'https://a.example/1', text: 'Twilight Sessions. Saturday 8 November 2026 7:00pm. Sidney Myer Music Bowl. Free public entry, all welcome.' },
  { id: 'job-1:r2', name: 'fetch_url', ok: true, executed: true, reading: 'extracted', url: 'https://a.example/2', text: 'Heritage Walk. Sunday 9 November 2026 10:00am. Royal Botanic Gardens. Bookings open to the public.' },
];
const event = (name, startsAt, place, quote, id, match, tags) => ({ evidence: [{ id, quote }], fields: { name, startsAt, place, participation: 'public' }, match, diversity: 8, reason: 'fits two people', tags });
function ledger() {
  const steps = [
    { action: 'contract', data: JSON.stringify({ category: 'events', unit: 'events', coverage: ['music', 'outdoor'] }) },
    { action: 'batch', data: JSON.stringify({ items: [event('Twilight Sessions', '2026-11-08T19:00:00+11:00', 'Sidney Myer Music Bowl', 'Saturday 8 November 2026 7:00pm. Sidney Myer Music Bowl. Free public entry', 'job-1:r1', 34, ['music', 'outdoor']), { fields: { name: 'Laneway Jazz' }, match: 20, diversity: 5, reason: 'title only', tags: [] }], gaps: [] }) },
    { action: 'batch', data: JSON.stringify({ items: [event('Heritage Walk', '2026-11-09T10:00:00+11:00', 'Royal Botanic Gardens', 'Sunday 9 November 2026 10:00am. Royal Botanic Gardens. Bookings open to the public', 'job-1:r2', 30, ['outdoor'])], gaps: [] }) },
  ];
  let state; return steps.map(step => (state = updateTaskEvaluation(state, step, { goal, revision: 1, observations, resourceUse: { elapsedMs: 9000, toolCalls: 4, inputTokens: 3000 } }), taskEvaluationSnapshot(state)));
}
const snapshots = ledger();
const T0 = Date.now() - 90000, at = s => new Date(T0 + s * 1000).toISOString();
function events(upTo = Infinity) {
  return [
    { kind: 'pipeline', id: 'task-evaluation:1', module: 'compute', name: 'Task evaluation', status: 'completed', evaluation: snapshots[0], at: at(2) },
    { kind: 'pipeline', id: 'internal:1', module: 'compute', name: '检索成员', role: 'research', limits: { rounds: 4 }, status: 'running', input: 'Find public weekend events and read the official pages', at: at(3) },
    { kind: 'operation', id: 'job-1:s1', module: 'search', name: 'web_search', status: 'running', query: 'Melbourne weekend music', at: at(4) },
    { kind: 'operation', id: 'job-1:s1', module: 'search', name: 'web_search', status: 'completed', resultSummary: '2 sources', at: at(6) },
    { kind: 'operation', id: 'job-1:f1', module: 'search', name: 'fetch_url', status: 'running', input: 'https://a.example/1', at: at(7) },
    { kind: 'pipeline', id: 'task-evaluation:2', module: 'compute', name: 'Task evaluation', status: 'completed', evaluation: snapshots[1], at: at(9) },
    { kind: 'operation', id: 'job-1:f1', module: 'search', name: 'fetch_url', status: 'completed', at: at(11) },
    { kind: 'pipeline', id: 'internal:1', status: 'completed', output: 'Two official pages read', at: at(12) },
    { kind: 'pipeline', id: 'task-evaluation:3', module: 'compute', name: 'Task evaluation', status: 'completed', evaluation: snapshots[2], at: at(14) },
    { kind: 'pipeline', id: 'goal-check:4', module: 'compute', messageId: 'stage.delivery', status: 'completed', output: 'Both picks verified against their pages', at: at(16) },
  ].slice(0, upTo);
}

test('war room shows only recorded facts, traces every number, opens on click, keeps the visible orbit moving through delivery and replay and fits a phone', { timeout: 120000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'melo-task-space-'));
  const proof = resolve('.tmp/task-space-orbit');
  await mkdir(proof, { recursive: true });
  const recorder = createExecutionRecorder({ home, runId: 'board-run', chatId: 'board-chat' }, goal);
  recorder.scene.startedAt = at(0);
  for (const row of events()) recorder.event(row);
  await recorder.finish('completed', { id: 'answer' });
  const plain = createExecutionRecorder({ home, runId: 'plain-run', chatId: 'plain-chat' }, 'What is 2 + 2?');
  plain.event({ kind: 'operation', id: 'calc', module: 'compute', name: 'calculator', status: 'completed', expression: '2 + 2', result: '4' });
  await plain.finish('completed', { id: 'plain-answer' });
  // Review 2026-11-07: a single fact (no contract), dispatched once and checked twice.
  const requirement = (text, kind, status, evidenceIds) => ({ text, kind, status, evidenceIds });
  const weather = createExecutionRecorder({ home, runId: 'weather-run', chatId: 'weather-chat' }, '悉尼明天天气怎么样');
  weather.scene.startedAt = at(0);
  for (const row of [
    { kind: 'pipeline', id: 'internal:1', name: '检索成员', role: 'research', status: 'running', input: '读悉尼明天的预报' },
    { kind: 'operation', id: 'job-1:forecast', module: 'search', name: 'fetch_url', status: 'completed', input: 'https://fixture.invalid/sydney', resultSummary: '已读取网页文本' },
    { kind: 'pipeline', id: 'internal:1', status: 'completed', output: '预报已读到' },
    { kind: 'pipeline', id: 'goal-check:2', status: 'failed', output: '缺少降雨时段', goalReview: { v: 1, decision: 'continue', reason: 'GOAL_INCOMPLETE', corrections: 1, correctionLimit: 2,
      requirements: [requirement('明天的气温', 'external_fact', 'met', ['job-1:forecast']), requirement('下雨的时段', 'external_fact', 'missing', [])] } },
    { kind: 'pipeline', id: 'goal-check:4', status: 'completed', output: '预报已读到', goalReview: { v: 1, decision: 'complete', reason: 'GOAL_DELIVERY_SUPPORTED', corrections: 1, correctionLimit: 2,
      requirements: [requirement('明天的气温', 'external_fact', 'met', ['job-1:forecast']), requirement('下雨的时段', 'external_fact', 'met', ['forecast', 'hourly']), requirement('用中文回答', 'response', 'met', [])] } },
  ]) weather.event(row);
  await weather.finish('completed', { id: 'weather-answer' });
  // A calculation the lead did itself and checked once: no assignment at all.
  const checked = createExecutionRecorder({ home, runId: 'checked-run', chatId: 'checked-chat' }, '12 乘 7 是多少');
  checked.scene.startedAt = at(0);
  checked.event({ kind: 'operation', id: 'calc', module: 'compute', name: 'calculator', status: 'completed', expression: '12 * 7', result: '84' });
  checked.event({ kind: 'pipeline', id: 'goal-check:1', status: 'completed', output: '乘积已算出', goalReview: { v: 1, decision: 'complete', reason: 'GOAL_DELIVERY_SUPPORTED', corrections: 0, correctionLimit: 2,
    requirements: [requirement('12 乘 7 的结果', 'external_fact', 'met', ['calc'])] } });
  await checked.finish('completed', { id: 'checked-answer' });
  await new Promise(r => setTimeout(r, 300));
  await writeFile(join(home, 'desktop/state.json'), JSON.stringify({ chats: [
    { id: 'board-chat', title: 'board', messages: [{ id: 'answer', role: 'assistant', content: 'ok', metadata: { runId: 'board-run' } }] },
    { id: 'plain-chat', title: 'plain', messages: [{ id: 'plain-answer', role: 'assistant', content: '4', metadata: { runId: 'plain-run' } }] },
    { id: 'weather-chat', title: 'weather', messages: [{ id: 'weather-answer', role: 'assistant', content: '24 度', metadata: { runId: 'weather-run' } }] },
    { id: 'checked-chat', title: 'checked', messages: [{ id: 'checked-answer', role: 'assistant', content: '84', metadata: { runId: 'checked-run' } }] }],
    chatRuns: [{ runId: 'board-run', chatId: 'board-chat', status: 'completed', createdAt: at(0) }, { runId: 'plain-run', chatId: 'plain-chat', status: 'completed', createdAt: at(0) }, { runId: 'weather-run', chatId: 'weather-chat', status: 'completed', createdAt: at(0) }, { runId: 'checked-run', chatId: 'checked-chat', status: 'completed', createdAt: at(0) }] }));
  let browser;
  const child = spawn(process.execPath, ['src/server.js', '--host', '127.0.0.1', '--port', '0'], { cwd: resolve('.'), env: { ...process.env, MELO_HOME: home, MELO_TEST_MODE: '1', MELO_DREAMING_ENABLED: '0', MELO_MEMORY_RUNTIME: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  let log = ''; child.stderr.on('data', c => { log += c; });
  try {
    const base = await new Promise((ok, fail) => {
      const timer = setTimeout(() => fail(new Error(log.slice(-1500))), 15000);
      child.stdout.on('data', c => { log += c; const match = log.match(/listening at (http:\/\/127\.0\.0\.1:\d+)/); if (match) { clearTimeout(timer); ok(match[1]); } });
      child.once('exit', () => { clearTimeout(timer); fail(new Error(log.slice(-1500))); });
    });
    browser = await launchTestChrome(chromium);
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 1000 } });
    page.setDefaultTimeout(10000);
    const errors = []; page.on('pageerror', error => errors.push(error.message)); page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    const index = await readFile('desktop-ui/index.html', 'utf8');
    const importmap = index.match(/<script type="importmap">[\s\S]*?<\/script>/)[0];
    const sheets = [...index.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map(m => `<link rel="stylesheet" href="${m[1]}">`).join('');
    await page.route('**/task-space-fixture*', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${sheets}${importmap}<style>body{margin:0;padding:18px;box-sizing:border-box;background:var(--bg)}</style></head><body><main class="chat-thread" id="fixture"></main><script type="module">
      import * as panel from '/executionPanel.js'; window.panel = panel;
      const chat = new URL(location.href).searchParams.get('chat');
      document.querySelector('#fixture').innerHTML = panel.renderExecutionPanel();
      const ids = { 'plain-chat': ['plain-answer', 'plain-run'], 'weather-chat': ['weather-answer', 'weather-run'], 'checked-chat': ['checked-answer', 'checked-run'] }[chat] || ['answer', 'board-run'];
      panel.syncExecutionPanel({ chat: { id: chat, messages: [{ id: ids[0], role: 'assistant', content: chat === 'board-chat' ? '已核实两项活动，详情见来源。' : '回复', metadata: { runId: ids[1] } }] }, leadName: 'Fixture Lead' });
      window.fixtureReady = true;
    </script></body></html>` }));
    const open = async chat => {
      await page.goto(`${base}/task-space-fixture?chat=${chat}`); await page.waitForFunction(() => window.fixtureReady);
      const toggle = page.locator('#execution-panel [data-execution-action="toggle"]'); await toggle.waitFor();
      if (await page.locator('#execution-war-room').evaluate(el => el.hidden)) await toggle.click();
      await page.locator('#execution-war-room .war-portrait canvas').waitFor();
    };
    const room = page.locator('#execution-war-room'), art = room.locator('.war-portrait'), band = room.locator('.war-band'), detail = room.locator('[data-cell="detail"]');
    const count = async () => Number((await detail.locator('.war-count').innerText()).match(/\d+/)[0]);
    const back = () => detail.locator('[data-war-back]').click();
    const frames = () => art.evaluate(el => Number(el.dataset.frames));
    const orbitPixels = () => art.locator('canvas').evaluate(async canvas => {
      const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
      return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', pixels)));
    });
    const expectOrbitMotion = async () => {
      await art.scrollIntoViewIfNeeded();
      const before = await orbitPixels();
      const count = await frames();
      await page.waitForFunction(n => Number(document.querySelector('.war-portrait').dataset.frames) > n + 2, count, { timeout: 3000 });
      assert.notDeepEqual(await orbitPixels(), before, 'the stars actually move in the visible result');
    };
    const framed = async () => {
      await page.waitForFunction(() => document.querySelector('.war-portrait.drawn img')?.naturalWidth > 0);
      const card = await art.boundingBox(), steps = await room.locator('.war-actions').boundingBox();
      assert.ok(card.width >= 100 && card.height >= 65 && card.width > card.height && card.x + card.width <= steps.x + 1);
      assert.equal(await art.evaluate(el=>getComputedStyle(el).backgroundColor),'rgba(0, 0, 0, 0)');
      assert.equal(await art.locator('canvas').evaluate(canvas=>{
        const ctx=canvas.getContext('2d');
        const {data}=ctx.getImageData(0,0,canvas.width,canvas.height);
        let clear=0,opaque=0;
        for(let i=3;i<data.length;i+=4) {
          if(!data[i])clear++;
          if(data[i]>=246)opaque++;
        }
        return data[3]===0 && clear>canvas.width*canvas.height*.3 && opaque>canvas.width*canvas.height*.06;
      }),true,'most of the margin around Melo remains optically clear');
      assert.equal(await page.evaluate(() => document.querySelector('.war-content').scrollWidth > innerWidth), false);
    };
    await open('board-chat'); await framed();
    const map = room.locator('.task-map');
    await room.locator('.task-map[data-ready="true"]').waitFor();
    const shown = () => map.locator('[data-module]').evaluateAll(list => list.map(b=>b.dataset.module));
    assert.deepEqual(await shown(), ['compute','search']);
    await map.locator('[data-zoom="0.1"]').click();
    assert.equal(await map.locator('[data-map-reset]').textContent(),'110%');
    await map.locator('[data-map-reset]').click();
    const seek = ms=>map.locator('input').evaluate((el,n)=>{el.value=n;el.dispatchEvent(new Event('input'));},ms);
    await seek(3500);
    assert.deepEqual(await shown(), ['compute']);
    await seek(4500);
    assert.equal(await map.locator('[data-module=search]').getAttribute('data-active'),'true');
    await map.locator('[data-module=search]').click();
    assert.equal(await count(),1);
    await back();
    await map.locator('[data-map-play]').click();
    await page.waitForFunction(()=>Number(document.querySelector('.task-map input').value)>4570);
    await seek(999999);
    assert.deepEqual(await shown(),['compute','search']);
    await room.locator('.war-content').evaluate(el=>el.scrollTop=0);
    await band.locator('[data-cell="gate"] .war-gate').waitFor();
    // Rail: only phases that happened, delivery last.
    assert.deepEqual(await room.locator('.war-rail li').evaluateAll(rows => rows.map(row => row.dataset.phase)), ['contract', 'evaluate', 'dispatch', 'review', 'deliver']);
    // Band figures equal the shared ledger's own numbers.
    const last = snapshots.at(-1), qualified = last.candidates.filter(r => ['primary', 'alternative', 'eligible'].includes(r.tier)), top = Math.max(...qualified.map(r => r.total));
    assert.deepEqual(await band.locator('.war-cell').evaluateAll(cells => cells.map(cell => cell.dataset.cell)), ['log', 'dispatch', 'gate', 'heat', 'coverage', 'contract', 'regions']);
    const gate = deliveryGate(last);
    assert.deepEqual(await band.locator('.war-gate li .war-num').evaluateAll(rows => rows.map(row => row.textContent.replace(' ✓', ''))), gate.rows.map(row => row.value));
    assert.equal(await band.locator('.war-heat tbody tr[data-row-key]').count(), last.candidates.length);
    assert.equal(await band.locator('.war-heat td[data-s="verified"]').count(), last.candidates.reduce((sum, row) => sum + Object.values(row.fields).filter(v => v === 'verified').length, 0));
    assert.match(await band.locator('[data-war-trace="candidates:top"]').innerText(), new RegExp(String(top)));
    assert.match(await band.locator('[data-cell="dispatch"]').innerText(), /#1/);
    assert.equal(await band.locator('.war-log li').last().getAttribute('data-verb'), 'deliver');
    assert.equal(await band.locator('.war-log li[data-verb="evaluate"]').count(), 3);
    assert.match(await band.locator('.war-contract').innerText(), /名称 · 时间 · 地点 · 参与方式/);
    assert.equal(await room.locator('.war-recent li').count(),3);
    assert.equal(await room.locator('.war-answer').innerText(),'已核实两项活动，详情见来源。');
    await page.screenshot({ path: join(proof, 'war-room-1280.png') });
    // Every number opens exactly the records it counts.
    const statusCalls = Number((await room.locator('.war-status [data-war-trace="calls"]').innerText()).match(/\d+/)[0]);
    await room.locator('.war-status [data-war-trace="calls"]').click();
    assert.equal(await count(), statusCalls); assert.equal(await detail.locator('.war-trace > li').count(), statusCalls); await back();
    await band.locator('[data-war-trace="candidates:all"]').click();
    assert.equal(await count(), last.candidates.length); await back();
    await band.locator('[data-war-trace="gate:count"]').click();
    assert.equal(await count(), qualified.length); await back();
    const memberCalls = Number((await band.locator('[data-war-trace="member:1"]').innerText()).match(/\d+/)[0]);
    await band.locator('[data-war-trace="member:1"]').click();
    assert.equal(await count(), memberCalls); await back();
    const regionCalls = [];
    for (const id of ['search', 'files', 'compute', 'tools', 'create']) {
      await room.locator(`[data-war-region="${id}"]`).click();
      const calls = await detail.locator('.war-trace > li[data-status] button[data-war-record]').evaluateAll(rows => rows.filter(row => !/^(model|reply|task-evaluation|goal-check|internal)/.test(row.dataset.warRecord)).length);
      regionCalls.push(calls);
      // Its sources, summaries and results sit in the detail list, never over the space.
      const over = await room.evaluate(el => { const stage = el.querySelector('.war-stage').getBoundingClientRect(); return [...el.querySelectorAll('.war-extra *')].filter(n => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.top < stage.bottom - 1 && r.bottom > stage.top + 1; }).map(n => n.className).slice(0, 3); });
      assert.deepEqual(over, [], `${id}: region records drawn over the space`);
      await back();
    }
    assert.equal(regionCalls.reduce((a, b) => a + b, 0), statusCalls, 'the regions add up to the total; nothing counts twice');
    assert.equal(regionCalls[3], 0, 'no web search counts under 工具调用');
    for (const [width,height] of [[1024,700],[1440,900],[393,852]]) {
      await page.setViewportSize({width,height}); await framed();
    }
    await page.screenshot({path:join(proof,'war-room-393.png')});
    await room.locator('[data-war-close]').click();
    const live = createExecutionScene({runId:'live-orbit',chatId:'board-chat',query:'复核活动来源'});
    for (let i=0;i<30;i++) applyExecutionEvent(live,{kind:'operation',id:'read-'+i,module:'search',name:'fetch_url',status:'completed',input:'source '+i});
    const send = () => page.evaluate(scene=>window.panel.receiveExecutionScene(scene),JSON.parse(JSON.stringify(live)));
    await send(); assert.equal(await room.isHidden(),true);
    await page.locator('#execution-panel [data-execution-action="toggle"]').click();
    await art.scrollIntoViewIfNeeded();
    await page.waitForFunction(()=>Number(document.querySelector('.war-portrait').dataset.frames)>6);
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.waitForTimeout(180); const still = await frames(); await page.waitForTimeout(200);
    assert.equal(await frames(),still);
    await page.emulateMedia({reducedMotion:'no-preference'});
    await page.waitForFunction(f=>Number(document.querySelector('.war-portrait').dataset.frames)>f+2,still);
    const logBody = room.locator('[data-cell="log"] .war-body');
    assert.equal(await logBody.evaluate(el=>Math.round(el.scrollHeight-el.scrollTop-el.clientHeight)),0);
    await logBody.evaluate(el=>el.scrollTop=0); await page.waitForTimeout(100);
    applyExecutionEvent(live,{kind:'operation',id:'read-30',module:'search',name:'fetch_url',status:'running',input:'last page'});
    await send(); assert.equal(await logBody.evaluate(el=>el.scrollTop),0);
    await room.locator('[data-war-latest]').click();
    assert.equal(await logBody.evaluate(el=>Math.round(el.scrollHeight-el.scrollTop-el.clientHeight)),0);
    assert.equal(await room.locator('.war-recent li').count(),3);
    await art.scrollIntoViewIfNeeded(); await page.screenshot({path:join(proof,'running-phone.png')});
    finishExecutionScene(live,{status:'completed',message:{id:'answer',metadata:{completion:{outcome:'partial',goalState:'unverified'}}}});
    await send();
    await expectOrbitMotion();
    assert.equal(await room.locator('.war-result').getAttribute('data-state'),'partial');
    assert.doesNotMatch(await room.locator('.war-answer').innerText(),/已核实两项活动/);
    // A remembered region comes back on first open, camera and detail both, though the renderer loads after the restore.
    await page.evaluate(() => localStorage.setItem('melo-scene-view:board-run', JSON.stringify({ focus: 'compute', more: false, slot: 0, zoom: 1 })));
    await page.setViewportSize({ width: 1280, height: 1000 });
    await open('board-chat');
    assert.equal(await band.getAttribute('data-mode'), 'detail');
    assert.match(await detail.locator('header').innerText(), /分析与计算/);
    await page.evaluate(() => localStorage.removeItem('melo-scene-view:board-run'));
    // An ordinary chat: no evaluation cells, no invented phases.
    await page.setViewportSize({ width: 1280, height: 1000 });
    await open('plain-chat');
    await room.locator('.war-result:not([hidden])').waitFor();
    await expectOrbitMotion(); // Reopened completed history has no live events to drive redraws.
    await band.locator('[data-cell="regions"]').waitFor();
    assert.equal(await band.getAttribute('data-mode'), 'plain');
    assert.equal(await band.locator('[data-cell="gate"], [data-cell="heat"]').count(), 0);
    assert.deepEqual(await room.locator('.war-rail li').evaluateAll(rows => rows.map(row => row.dataset.phase).filter(key => key !== 'deliver')), []);
    assert.match(await band.locator('[data-cell="regions"]').innerText(), /分析与计算\s*1 次调用/);
    assert.deepEqual(errors, []);
    // Review 2026-11-07: a single fact without a contract shows its delivery checks, not four empty panels.
    await open('weather-chat');
    await band.locator('[data-cell="gate"] .war-gate svg').waitFor();
    assert.equal(await band.getAttribute('data-mode'), 'board');
    assert.equal(await band.locator('[data-cell="gate"] .war-gate text').textContent(), '3/3');
    assert.equal(await band.locator('[data-cell="gate"] .war-arc').count(), 3, 'one arc per requirement the last check judged');
    assert.match(await band.locator('[data-cell="gate"]').innerText(), /核验通过 · 每项要求都有证据/);
    assert.deepEqual(await band.locator('[data-cell="heat"] tbody th').allInnerTexts(), ['明天的气温', '下雨的时段', '用中文回答']);
    assert.match(await band.locator('[data-cell="heat"] .war-ledger').innerText(), /要求\s*3[\s\S]*满足\s*3[\s\S]*缺失\s*0[\s\S]*证据\s*3/);
    assert.match(await band.locator('[data-cell="coverage"] .war-fields').innerText(), /外部事实\s*100%[\s\S]*回答\s*100%/);
    const checklist = await band.locator('[data-cell="contract"]').innerText();
    assert.match(checklist, /没有合同 · 以核验清单为准/); assert.match(checklist, /第 2 次 · 核验通过/); assert.match(checklist, /✓ 外部事实\s*下雨的时段/); assert.match(checklist, /补证\s*1 \/ 2/);
    assert.equal(await band.locator('.war-empty').count(), 0, 'no empty panel');
    // A requirement opens its cited evidence: the member's recorded call, and an id no call matches.
    await band.locator('[data-cell="heat"] [data-war-trace="review:req-1"]').click();
    assert.match(await detail.locator('header').innerText(), /下雨的时段/);
    assert.equal(await count(), 2);
    assert.match(await detail.locator('.war-trace').innerText(), /证据编号，未对应到本次记录里的调用/);
    await back();
    await band.locator('[data-cell="gate"] [data-war-trace="review:checks"]').click();
    assert.equal(await count(), 2, 'both checks are listed');
    await back();
    await page.screenshot({ path: join(proof, 'no-contract-review.png') });
    assert.deepEqual(errors, []);
    // Checked without any assignment: regions and resources stay, the check joins them, no empty assignment panel.
    await open('checked-chat');
    await band.locator('[data-cell="gate"] .war-gate svg').waitFor();
    assert.equal(await band.getAttribute('data-mode'), 'checked');
    assert.deepEqual(await band.locator('.war-cell').evaluateAll(cells => cells.map(cell => cell.dataset.cell)), ['log', 'regions', 'resources', 'gate', 'contract']);
    assert.equal(await band.locator('[data-cell="gate"] .war-gate text').textContent(), '1/1');
    assert.match(await band.locator('[data-cell="contract"]').innerText(), /第 1 次 · 核验通过/);
    assert.equal(await band.locator('.war-empty').count(), 0, 'no empty panel');
    await page.screenshot({ path: join(proof, 'checked-without-assignment.png') });
    // Evidence count → requirement → the call it cites → that call's execution record.
    await band.locator('[data-cell="gate"] [data-war-trace="review:requirements"]').click();
    await detail.locator('.war-trace button.war-req[data-war-trace="review:req-0"]').click();
    assert.match(await detail.locator('header').innerText(), /12 乘 7 的结果/);
    assert.equal(await count(), 1);
    await detail.locator('.war-trace [data-war-record="calc"]').click();
    assert.match(await detail.locator('header').innerText(), /执行详情/);
    await back();
    // The check list opens the same evidence.
    await band.locator('[data-cell="contract"] .war-checklist [data-war-trace="review:req-0"]').click();
    assert.match(await detail.locator('header').innerText(), /12 乘 7 的结果/);
    await back();
    assert.deepEqual(errors, []);
    // A device without Canvas still opens the source and requirement records.
    await page.addInitScript(()=>{HTMLCanvasElement.prototype.getContext=()=>null;});
    await open('board-chat');
    assert.equal(await art.getAttribute('data-mode'),'portrait');
    assert.equal(await room.locator('[data-war-region]').count(),5);
    await room.locator('[data-war-region="search"]').click(); await detail.waitFor();
  } finally {
    await browser?.close(); child.kill('SIGTERM');
    const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
    await exited; clearTimeout(timeout);
    await rm(home, { recursive: true, force: true });
  }
});
