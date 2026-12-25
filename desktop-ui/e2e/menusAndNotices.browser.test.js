import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { journey } from '../../src/testSupport/e2e/journey.js';

const PICTURES = fileURLToPath(new URL('../../.tmp/e2e/menus-and-notices/', import.meta.url));
// The content of the smallest window desktop-app/main.swift allows, and a large one.
const SMALLEST = { width: 1080, height: 692 }, LARGE = { width: 1728, height: 1080 };
const LONG = 'a_name_without_any_space_that_is_longer_than_every_menu_and_every_column_of_the_window';
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

/** What is wrong with the open menus: outside the window, over the sidebar, or with text that is cut and cannot be read elsewhere. */
function menuProblems(selector) {
  const problems = [], shown = [...document.querySelectorAll(selector)].filter(node => node.checkVisibility());
  if (!shown.length) problems.push(`${selector} is not open`);
  const sidebar = document.querySelector('.reading-sidebar'), pen = document.createElement('canvas').getContext('2d');
  for (const menu of shown) {
    const box = menu.getBoundingClientRect(), name = menu.className.split(' ')[0];
    if (box.left < 0 || box.top < 0 || box.right > innerWidth || box.bottom > innerHeight) problems.push(`${name} leaves the window`);
    if (!sidebar.contains(menu) && box.left < sidebar.getBoundingClientRect().right) problems.push(`${name} covers the sidebar`);
    for (const node of menu.querySelectorAll('*')) {
      if (!node.checkVisibility()) continue;
      const style = getComputedStyle(node), label = `${name}: ${(node.textContent || node.placeholder || '').trim().slice(0, 30)}`;
      const room = node.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      const wide = text => { pen.font = style.font; return pen.measureText(text).width > room + 1; };
      if (node.matches('select')) {
        if ([...node.options].some(option => wide(option.textContent)) && style.textOverflow !== 'ellipsis') problems.push(`${label} (choice cut)`);
      } else if (node.matches('input[placeholder]')) {
        if (wide(node.placeholder)) problems.push(`${label} (hint cut)`);
      } else if (node.scrollWidth > node.clientWidth + 1 && style.overflowX !== 'visible' && !(style.textOverflow === 'ellipsis' && node.closest('[title]'))) problems.push(`${label} (text cut)`);
      if (parseFloat(style.fontSize) < 11 && [...node.childNodes].some(child => child.nodeType === 3 && child.textContent.trim())) problems.push(`${label} (${style.fontSize})`);
    }
  }
  return problems;
}

test('every menu opens inside the window, beside the sidebar and with its text whole', { timeout: 120_000 }, journey({
  entry: 'src/server.js', locale: 'zh-CN', model: { reply: () => '好的。' },
  state: {
    chats: [], projects: [{ id: 'long', name: LONG, summary: '' }],
    artifacts: [{ id: 'long', title: LONG, kind: 'note', content: LONG }],
  },
}, async ({ melo, openPage }) => {
  await mkdir(PICTURES, { recursive: true });
  const page = await openPage({ viewport: SMALLEST });
  const problems = [];
  const check = async (where, selector, name) => {
    // A <details> tells the page a moment later that it opened.
    await page.locator(`${selector}:popover-open`).first().waitFor({ timeout: 2_000 }).catch(() => problems.push(`${where} ${name} menu does not float above the page`));
    if (where.startsWith('zh-CN')) await page.screenshot({ path: `${PICTURES}${where}-${name}.png` });
    for (const problem of await page.evaluate(menuProblems, selector)) problems.push(`${where} ${problem}`);
  };
  const tools = page.locator('.composer-tools > summary'), escape = () => page.keyboard.press('Escape');
  for (const [language, size] of [['zh-CN', LARGE], ['zh-CN', SMALLEST], ['en', SMALLEST], ['ja', SMALLEST], ['ko', SMALLEST], ['es', SMALLEST]]) {
    const where = `${language}-${size.width}`;
    await page.setViewportSize(size);
    await melo.post('/api/settings/local', { preferences: { interfaceLanguage: language } });
    await page.reload();
    await page.waitForFunction(wanted => document.documentElement.lang === wanted, language);

    await page.locator('.language-switcher summary').click();
    await check(where, '.language-menu', 'language');
    await escape();
    assert.equal(await page.locator('.language-switcher[open]').count(), 0);

    await page.locator('[data-action=toggle-composer-attachment-menu]').click();
    await check(where, '.composer-attachment-menu', 'attachment');
    await escape();

    await tools.click();
    await check(where, '.reading-options', 'tools');
    for (const index of [0, 1]) {
      await page.locator('.composer-tools .conversation-context > summary').nth(index).click();
      await check(where, '.conversation-context[open] > .conversation-context-menu', `tools-${index}`);
      await escape();
    }
    await page.locator('[data-action=image-task-toggle]').click();
    await check(where, '.image-task-fields', 'image');
    await escape(); await escape();

    await page.locator('[data-action=toggle-agent-selector]').click();
    await check(where, '.agent-selector-dropdown', 'agent');
    await escape();

    await page.locator('[data-action=toggle-model-picker]').click();
    await check(where, '.model-picker-panel', 'model');
    if (!await page.locator('.model-picker-panel').evaluate(panel => panel.scrollHeight <= panel.clientHeight + 1)) problems.push(`${where} model-picker-panel hides its last line`);
    await page.locator('[data-action=toggle-model-picker]').click();

    await page.locator('#composer').fill('/');
    await check(where, '.slash-palette', 'slash');
    const hint = page.locator('.slash-palette-hint');
    if (!await hint.evaluate(node => { const box = node.getBoundingClientRect(); return node.contains(document.elementFromPoint(box.left + 12, box.bottom - 4)); })) problems.push(`${where} slash-palette hides its last line`);
    await escape();
    await page.locator('.slash-palette').waitFor({ state: 'detached' });
    assert.equal(await page.locator('#composer').inputValue(), '/');
    await page.locator('#composer').fill('');
  }
  assert.deepEqual(problems, []);

  // The keyboard still moves through the list, and a click outside puts it away.
  await page.locator('#composer').press('/');
  await page.locator('#composer').press('ArrowUp');
  const picked = page.locator('.slash-palette-item').last();
  assert.match(await picked.getAttribute('class'), /is-active/);
  assert.equal(await picked.evaluate(node => node.getBoundingClientRect().bottom <= node.parentElement.getBoundingClientRect().bottom + 1), true);
  await page.mouse.click(700, 20);
  await page.locator('.slash-palette').waitFor({ state: 'detached' });
  await page.locator('#composer').fill('');

  // A long file name ends in an ellipsis and is whole on hover.
  await page.locator('#composer-attachment-input').setInputFiles({ name: `${LONG}.png`, mimeType: 'image/png', buffer: PIXEL });
  await page.locator('.composer-attachment-label').waitFor();
  assert.match(await page.locator('.composer-attachment-label').getAttribute('title'), new RegExp(LONG));
  await tools.click();
  await page.locator('[data-action=image-task-toggle]').click();
  await page.locator('.image-task-fields:popover-open').waitFor();
  assert.deepEqual(await page.evaluate(menuProblems, '.image-task-fields'), []);
}));

const TEXTS = ['第一件事', '第二件事', '第三件事', '第四件事'], SET = '都记下了。';
const reply = ({ toolResults }) => toolResults.length ? SET
  : { toolCalls: TEXTS.map(text => ({ name: 'reminder', arguments: { action: 'set', delaySeconds: 6, time: null, text, id: null } })) };

/** Which of the notices lie over the input, over the open list or over each other, and which of them let the page show through. */
function noticeProblems() {
  const all = selector => [...document.querySelectorAll(selector)].filter(node => node.checkVisibility());
  const meet = (one, other) => {
    const a = one.getBoundingClientRect(), b = other.getBoundingClientRect();
    return Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
  };
  const notices = all('.flash-toast,.undo-toast,.transcript-toast'), lists = all('.live-runs__list'), controls = all('.composer-card');
  const seeThrough = node => { const color = getComputedStyle(node).backgroundColor.match(/[\d.]+/g).map(Number); return color.length > 3 && color[3] < 1; };
  return {
    notices: notices.length, lists: lists.length,
    problems: [
      ...notices.filter(notice => controls.some(control => meet(notice, control))).map(notice => `${notice.textContent} is over the message input`),
      ...notices.filter(notice => lists.some(list => meet(notice, list))).map(notice => `${notice.textContent} is over the list`),
      ...notices.filter((notice, index) => notices.slice(index + 1).some(other => meet(notice, other))).map(notice => `${notice.textContent} is over another notice`),
      ...[...notices, ...lists].filter(seeThrough).map(node => `${node.className} lets the page show through`),
    ],
  };
}

test('notices and the open list of runs lie beside each other and never over the message input', { timeout: 90_000 }, journey({
  entry: 'src/server.js', locale: 'zh-CN', model: { reply },
}, async ({ melo, openPage }) => {
  await mkdir(PICTURES, { recursive: true });
  const chatId = await melo.openChat();
  const page = await openPage({ viewport: SMALLEST });
  await page.locator('#composer').fill('过一会儿提醒我');
  await page.locator('#composer').press('Enter');
  await page.locator('.message.assistant:not(.is-streaming)').filter({ hasText: SET }).waitFor();
  await page.locator('.reading-sidebar [data-action=new-chat]').click();
  await page.locator('.kept-notices .ui-notice').nth(TEXTS.length - 1).waitFor({ timeout: 12_000 });

  const look = async (name, expected) => {
    await page.screenshot({ path: `${PICTURES}notices-${name}.png` });
    const found = await page.evaluate(noticeProblems);
    assert.deepEqual({ name, ...found }, { name, ...expected, problems: [] });
  };
  const say = text => page.evaluate(async text => (await import('/feedback.js')).notify({ level: 'success', text }), text);
  const list = page.locator('.live-runs__toggle');
  await say('已复制');
  await look('closed', { notices: TEXTS.length + 1, lists: 0 });
  await list.click();
  await look('list', { notices: TEXTS.length + 1, lists: 1 });
  await page.setViewportSize(LARGE);
  await look('list-large', { notices: TEXTS.length + 1, lists: 1 });

  // The same in a conversation, where the input is at the bottom of the window.
  await page.setViewportSize(SMALLEST);
  await page.locator(`.live-run [data-chat-id="${chatId}"]`).click();
  await page.locator('.message.assistant').first().waitFor();
  while (await page.locator('.notice-corner button').count()) await page.locator('.notice-corner button').first().click();
  await say('已复制');
  await look('chat', { notices: 1, lists: 0 });
}));
