import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { launchTestChrome } from '../src/testSupport/testChrome.js';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, basename } from 'node:path';

test('chat composer grows from two to three visual lines and scrolls without losing its draft', { timeout: 90000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'melo-density-'));
  const proof = resolve('.tmp/chat-density-20261014');
  await mkdir(proof, { recursive: true }); await mkdir(join(home, 'desktop'));
  await writeFile(join(home, 'desktop/state.json'), JSON.stringify({
    chats: [{ id: 'density-chat', source: 'desktop', title: '阅读密度验收', agentId: 'main', messages: [
      { id: 'question', role: 'user', content: '请用几段文字说明今天的工作安排。', createdAt: new Date().toISOString() },
      { id: 'answer', role: 'assistant', content: Array.from({ length: 8 }, (_, i) => `第 ${i + 1} 项：先核对任务的目标与资料，再按顺序完成、检查并保存结果。每一步保留必要的记录，方便后续回看和继续处理。`).join('\n\n'), createdAt: new Date().toISOString() },
    ] }], settings: { activeView: 'chat', selectedChatId: 'density-chat', localPreferences: {interfaceLanguage:'zh-CN'} },
  }));
  // MELO_HOME alone still lets the server inherit the host's Codex login.
  const env = { ...process.env, MELO_HOME: home, CODEX_HOME: join(home, 'codex'),
    MELO_TEST_MODE: '1', MELO_DREAMING_ENABLED: '0', MELO_MEMORY_RUNTIME: '0' };
  await mkdir(env.CODEX_HOME);
  for (const key of ['MELO_AUTH_MODE', 'MELO_MODEL', 'MELO_API_KEY', 'MELO_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_BASE_URL']) delete env[key];
  const child = spawn(process.execPath, ['src/server.js', '--host', '127.0.0.1', '--port', '0'], {
    cwd: resolve('.'), env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit'); let log = '', browser;
  child.stderr.on('data', c => { log += c; });
  try {
    const base = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(log.slice(-1500))), 20000);
      child.stdout.on('data', c => { log += c; const match = log.match(/listening at (http:\/\/127\.0\.0\.1:\d+)/); if (match) { clearTimeout(timer); resolve(match[1]); } });
      child.once('exit', () => { clearTimeout(timer); reject(new Error(log.slice(-1500))); });
    });
    await fetch(base + '/api/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ activeView: 'chat', selectedChatId: 'density-chat' }) });
    // Equivalent to “暂不启用” in this disposable test home; no MCP is enabled.
    await fetch(base + '/api/settings/model', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ productivityMcpsConsented: true }) });
    // This fixture asserts Chinese labels, independent of the host locale.
    assert.equal((await fetch(base + '/api/settings/local', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({preferences:{interfaceLanguage:'zh-CN'}})})).status,200);
    browser = await launchTestChrome(chromium);
    const page = await browser.newPage({ viewport: { width: 1200, height: 850 } });
    page.setDefaultTimeout(10000);
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    const composer = page.locator('#composer');
    const metrics = () => page.evaluate(() => {
      const c = document.querySelector('#composer'), s = getComputedStyle(c), reply = document.querySelector('.message.assistant .message-bubble');
      return { height: c.clientHeight, scroll: c.scrollHeight, top: c.scrollTop, font: s.fontSize, line: parseFloat(s.lineHeight), overflow: s.overflowY, value: c.value,
        replyFont: reply ? getComputedStyle(reply).fontSize : null, replyHeight: reply?.clientHeight,
        readingWidth: document.querySelector('.chat-thread')?.clientWidth,
        readingHeight: document.querySelector('.thread-scroll-region')?.clientHeight,
        composerHeight: document.querySelector('.composer-shell').clientHeight };
    });
    const ready = async () => {
      await composer.waitFor();
      const consent = page.getByRole('dialog', { name: 'Productivity MCP consent' });
      if (await consent.isVisible()) await consent.getByRole('button', { name: /暂不启用/ }).click();
      await page.locator('.message.assistant').waitFor();
    };
    // Verify the extra notice separately, then measure the full configured composer.
    await page.goto(base); await ready();
    const notice = page.locator('.composer-shell > .alert');
    assert.ok(await notice.isVisible(), 'an unconfigured Codex connection must show a notice');
    const report = { unconfigured: await metrics() };
    assert.equal(report.unconfigured.height, 40);
    const configured = await fetch(base + '/api/settings/model', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ authMode: 'local', baseUrl: base + '/v1', model: 'fixture-model' }),
    });
    assert.ok(configured.ok);
    if (process.env.MELO_DENSITY_COMPARE === '1') {
      const names = ['app.js', 'styles.css', 'neural.css', 'neuralGlass.css', 'localSettings.css', 'executionPanel.css'];
      const intercept = async route => {
        const name = basename(new URL(route.request().url()).pathname);
        if (!names.includes(name)) return route.continue();
        await route.fulfill({ contentType: name.endsWith('.js') ? 'text/javascript' : 'text/css', body: await readFile(join(proof, 'before/desktop-ui', name), 'utf8') });
      };
      await page.route('**/*', intercept);
      await page.goto(base); await ready();
      report.before = await metrics(); await page.screenshot({ path: join(proof, 'desktop-before.png') });
      await page.unroute('**/*', intercept);
    }
    await page.goto(base); await ready();
    assert.equal(await notice.count(), 0, 'configured local connection');
    report.after = await metrics(); assert.equal(report.after.replyFont, '14px'); assert.equal(report.after.height, 40);
    assert.equal(report.after.line, 18);
    assert.ok(report.after.composerHeight < 120, 'the empty desktop composer stays compact');
    assert.equal(await page.locator('.neural-dashboard .topbar').count(), 0);
    await page.keyboard.press('Meta+k');
    await page.locator('#command-palette-input').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#command-palette-input').waitFor({ state: 'hidden' });
    const roleBounds = await page.locator('.composer-conversation-choice').boundingBox();
    const optionsBounds = await page.locator('.composer-tools > summary').boundingBox();
    assert.ok(Math.abs(roleBounds.y - optionsBounds.y) < 2, 'the image options launcher shares the role row instead of covering the textarea');
    await page.screenshot({ path: join(proof, 'desktop-after.png') });
    const setLines = async count => { await composer.fill(Array.from({ length: count }, (_, i) => `第 ${i + 1} 行`).join('\n')); return metrics(); };
    const two = await setLines(2), three = await setLines(3), four = await setLines(4), long = await setLines(12);
    assert.equal(two.height, 40); assert.equal(three.height - two.height, two.line);
    assert.equal(three.height, 3 * two.line + 4);
    assert.equal(four.height, three.height);
    assert.equal(four.overflow, 'auto');
    assert.ok(four.scroll > four.height); assert.equal(long.height, four.height);
    assert.equal(long.overflow, 'auto'); assert.ok(long.scroll > long.height);
    // Wheel input must move the text, without moving the reply area behind it.
    await composer.evaluate(el => { el.blur(); el.scrollTop = 0; });
    const threadTop = await page.locator('.thread-scroll-region').evaluate(el => el.scrollTop);
    await composer.hover(); await page.mouse.wheel(0, 80);
    await page.waitForFunction(() => document.querySelector('#composer').scrollTop > 0);
    assert.equal(await page.locator('.thread-scroll-region').evaluate(el => el.scrollTop), threadTop);
    // Opening a control re-renders the full app, including an unfocused composer.
    const scrolled = (await metrics()).top;
    await page.locator('[data-action=toggle-agent-selector]').click();
    assert.equal((await metrics()).value, long.value); assert.equal((await metrics()).top, scrolled);
    await page.locator('[data-action=toggle-agent-selector]').click();
    assert.equal((await setLines(1)).height, two.height);
    // Wrapping uses the rendered width; widening must shrink the same draft again.
    const wrappedDraft = '自动换行内容 '.repeat(14);
    await composer.fill(wrappedDraft); const wide = await metrics();
    assert.ok(await composer.evaluate(n => n.closest('.composer-card').offsetWidth <= 860));
    await page.setViewportSize({ width: 560, height: 850 });
    await page.waitForFunction(() => document.querySelector('#composer').clientHeight === 58);
    assert.equal((await metrics()).value, wrappedDraft);
    await page.setViewportSize({ width: 1600, height: 950 });
    await page.waitForFunction(() => document.querySelector('#composer').clientHeight < 58);
    assert.equal((await metrics()).value, wrappedDraft);
    assert.ok((await metrics()).readingWidth >= 950, 'large windows provide a wider reading area');
    // Shift+Enter remains a newline, and composing Enter never sends a draft.
    await composer.fill('中文输入'); await composer.press('End'); await composer.press('Shift+Enter');
    assert.equal(await composer.inputValue(), '中文输入\n');
    await composer.dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true });
    assert.equal(await composer.inputValue(), '中文输入\n');
    await page.setViewportSize({ width: 390, height: 844 }); await setLines(12);
    // The workspace re-lays out on the next frame after a resize (ResizeObserver,
    // then its transition); measure once it has settled, never mid-resize.
    // 2026-11-08: under release load a one-shot measure caught the 1600-wide layout.
    await page.waitForFunction(() => { const r = document.querySelector('[data-form=composer] button[type=submit]')?.getBoundingClientRect(); return !!r && r.x >= 0 && r.right <= 390 && r.bottom <= 844; }, null, { timeout: 5000 }).catch(() => {});
    const send = await page.locator('[data-form=composer] button[type=submit]').boundingBox();
    assert.ok(send.x >= 0 && send.x + send.width <= 390 && send.y + send.height <= 844, JSON.stringify(send));
    await page.screenshot({ path: join(proof, 'narrow-three-lines.png') });
    // The compact image options open as a popover, keeping the reply area stable.
    const heightBeforeOptions = (await metrics()).readingHeight;
    await page.locator('.composer-tools > summary').click();
    const option = page.locator('.image-task-options > button');
    assert.ok(await option.isVisible());
    await option.click();
    await page.locator('.image-task-fields').waitFor();
    assert.equal((await metrics()).readingHeight, heightBeforeOptions);
    const imageOptions = await page.locator('.image-task-fields').boundingBox();
    assert.ok(imageOptions.x >= 0 && imageOptions.x + imageOptions.width <= 390);
    await page.keyboard.press('Escape');
    await page.locator('.image-task-fields').waitFor({state:'hidden'});
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1200, height: 850 });
    await setLines(3);
    // Layout A: the composer's task-space button opens the full-screen war room over the chat.
    await page.locator('.atomic-button[data-execution-action=toggle]').click();
    await page.locator('#execution-war-room:not([hidden])').waitFor();
    assert.equal((await metrics()).height, 58, 'task-space layout uses the same line bounds');
    assert.equal((await setLines(12)).height, 58);
    await page.locator('#execution-war-room [data-war-close]').click();
    await page.locator('#execution-war-room').waitFor({ state: 'hidden' });
    await page.locator('[data-action=neural-overview]').click();
    await page.locator('.neural-home-composer').waitFor();
    assert.equal((await setLines(2)).height, 40); assert.equal((await setLines(3)).height, 58);
    assert.equal((await setLines(12)).height, 58, 'home composer also caps at three lines');
    await composer.fill('');
    report.lines = { two, three, four, long }; report.widthBefore = wide;
    // Code mode and directory size are context, never a count of edited files.
    const change = await fetch(base + '/api/settings', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ activeView: 'chat', activeMode: 'code', selectedChatId: 'density-chat' }) });
    assert.ok(change.ok);
    await page.reload();
    await page.locator('.code-thread-card .thread-header').waitFor();
    assert.equal((await setLines(2)).height, 40);
    assert.equal((await setLines(3)).height, 58);
    assert.equal((await setLines(4)).overflow, 'auto');
    await composer.fill('');
    const setFiles = count => page.evaluate(async n => {
      const { getBootstrap, render } = await import('/features/chat/context.js');
      getBootstrap().workspace.fileCount = n;
      render();
    }, count);
    await setFiles(0);
    const tags = page.locator('.code-layout .thread-header .chip');
    assert.deepEqual(await tags.allTextContents(), ['编程模式']);
    await setFiles(12);
    assert.deepEqual(await tags.allTextContents(), ['编程模式', '工作区文件 · 12']);
    for (const width of [1024, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.waitForFunction(w => {
        const header = document.querySelector('.code-layout .thread-header');
        return header && header.getBoundingClientRect().right <= w && (w > 460 || getComputedStyle(header).display === 'grid');
      }, width);
      const bounds = await page.evaluate(() => {
        const header = document.querySelector('.code-layout .thread-header');
        const title = header.querySelector('h1').getBoundingClientRect();
        const meta = header.querySelector('.thread-meta').getBoundingClientRect();
        const controls = [...header.querySelectorAll('.chip,button'), document.querySelector('[data-action=neural-back]')];
        return { gap: meta.top - title.bottom, overflow: header.scrollWidth - header.clientWidth,
          sameRow: header.querySelector('button').getBoundingClientRect().top < title.bottom,
          shapes: controls.map(n => [n.offsetHeight, getComputedStyle(n).borderRadius]) };
      });
      assert.ok(bounds.gap >= 11.9 && bounds.gap <= 16, JSON.stringify(bounds));
      assert.ok(bounds.sameRow && bounds.overflow <= 1, JSON.stringify(bounds));
      assert.deepEqual(bounds.shapes, Array(4).fill([32, '8px']));
      await page.mouse.move(1, 1);
      const ink = await page.evaluate(() => {
        const nodes = [document.querySelector('.code-layout .thread-meta .chip'),
          document.querySelector('[data-action=neural-back]'), document.querySelector('[data-action=toggle-code-inspector]')];
        return nodes.map(node => {
          const s = getComputedStyle(node);
          return { color: s.color, clear: s.backgroundImage === 'none' && s.backgroundColor === 'rgba(0, 0, 0, 0)' };
        });
      });
      assert.ok(ink.every(item => item.clear), JSON.stringify(ink));
      assert.notEqual(ink[0].color, ink[1].color, 'metadata must not look actionable');
      assert.equal(ink[1].color, ink[2].color, 'back and workspace share an action role');
    }
    // The action on a field row must match the adjacent select, not the compact tag size.
    for (const [activeView, row] of [['agent', '.agent-page-header'], ['model', '.llm-connection-navigation']]) {
      const result = await fetch(base + '/api/settings', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ activeView, activeMode: 'chat' }) });
      assert.ok(result.ok);
      await page.setViewportSize({ width: 800, height: 600 });
      await page.reload();
      const group = page.locator(row).first();
      await group.waitFor();
      if (activeView === 'model') await group.locator('select').first().selectOption('api-key');
      const action = group.locator('button:visible').first();
      await action.waitFor();
      const input = group.locator('select').last();
      const box = await input.boundingBox(), adjacent = await action.boundingBox();
      assert.equal(box.height, 40);
      assert.equal(adjacent.height, box.height);
      assert.equal(await action.evaluate(node => getComputedStyle(node).backgroundImage), 'none');
      assert.ok(Math.abs(box.y - adjacent.y) < 1, JSON.stringify({ activeView, box, adjacent }));
      for (const control of [input, action]) {
        assert.equal(await control.evaluate(n => getComputedStyle(n).borderRadius), '8px');
      }
    }
    // Selection survives rerender. Destructive options in the detached dialog
    // remain distinct even when the user chooses to keep the files.
    const artifacts = await fetch(base + '/api/settings', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ activeView: 'artifacts' }) });
    assert.ok(artifacts.ok);
    await page.reload();
    const results = page.locator('[data-action=artifact-collection][data-collection=results]');
    await results.click();
    assert.equal(await results.getAttribute('aria-pressed'), 'true');
    assert.equal(await results.evaluate(el => getComputedStyle(el).textDecorationLine), 'underline');
    assert.equal(await page.locator('[data-collection=knowledge]').getAttribute('aria-pressed'), 'false');
    await page.evaluate(async () => {
      const { askFileDecision } = await import('/chatFiles.js');
      window.pendingFileDecision = askFileDecision({ title: 'Example', exists: true });
    });
    const options = page.locator('dialog.chat-file-dialog button');
    const colors = await options.evaluateAll(nodes => nodes.map(node => getComputedStyle(node).color));
    assert.equal(colors.length, 3);
    // Confirm, then cancel, then what goes further, with the focus on cancel.
    assert.equal(colors[0], colors[2]);
    assert.notEqual(colors[0], colors[1]);
    assert.equal(await options.nth(1).evaluate(node => node === document.activeElement), true);
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => window.pendingFileDecision), 'cancel');
    assert.deepEqual(errors, []);
    await writeFile(join(proof, process.env.MELO_DENSITY_COMPARE === '1' ? 'comparison.json' : 'browser-results.json'), JSON.stringify(report, null, 2));
  } catch (error) {
    const page = browser?.contexts()[0]?.pages()[0];
    if (page) {
      await page.screenshot({ path: join(proof, 'browser-failure.png') }).catch(() => {});
      await writeFile(join(proof, 'browser-failure.txt'), await page.locator('body').innerText().catch(() => 'closed'));
    }
    throw error;
  } finally {
    // End live SSE connections before disposing the browser context.
    child.kill('SIGTERM'); const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    await exited; clearTimeout(timer);
    await browser?.close();
    await rm(home, { recursive: true, force: true });
  }
});
