import test from 'node:test';
import assert from 'node:assert/strict';
import { replyPlainText } from '../replyDocument.js';
import { journey } from '../../src/testSupport/e2e/journey.js';

const REPLY = '第一段正文，后面有 [一个链接](https://example.com/page) 和更多文字。\n\n- 一条列表\n\n> 一段引用\n\n| 名称 | 数量 |\n| --- | --- |\n| 甲 | 1 |\n\n```js\nconst value = 1;\n```';
const at = new Date().toISOString();
const messages = Array.from({ length: 6 }, (_, i) => [{ id: `q${i}`, role: 'user', content: `第 ${i + 1} 个问题`, createdAt: at }, { id: `a${i}`, role: 'assistant', content: REPLY, createdAt: at }]).flat();
const state = { chats: [{ id: 'reading', source: 'desktop', title: '阅读', agentId: 'main', messages }], projects: [], settings: { activeView: 'chat', selectedChatId: 'reading' } };
// Body text per setting; code and table headings keep the proportion they have at the standard size.
const SIZES = { small: 13, standard: 15, large: 18, larger: 20 };
const TEXT = { answer: '.message.assistant .message-bubble p', question: '.message.user .message-bubble p', list: '.reply-list-item p', quote: '.message-bubble blockquote p, .message-bubble blockquote', cell: '.reply-table td' };

test('the conversation text size setting reaches every part of a conversation in narrow and wide windows', { timeout: 90_000 }, journey({
  entry: 'src/server.js', locale: 'zh-CN', state, model: { reply: () => '好的。' },
}, async ({ melo, openPage }) => {
  await melo.openChat('reading');
  const page = await openPage({ viewport: { width: 1080, height: 700 } });
  for (const [textSize, body] of Object.entries(SIZES)) {
    await melo.post('/api/settings/local', { preferences: { textSize } });
    await page.reload();
    await page.locator(`html[data-melo-text-size=${textSize}] .reply-table`).first().waitFor();
    for (const viewport of [{ width: 1080, height: 700 }, { width: 1728, height: 1000 }, { width: 1080, height: 610 }]) {
      await page.setViewportSize(viewport);
      const shown = await page.evaluate(selectors => {
        const size = selector => parseFloat(getComputedStyle(document.querySelector(selector)).fontSize);
        const thread = document.querySelector('.thread-scroll-region');
        return { text: Object.fromEntries(Object.entries(selectors).map(([name, selector]) => [name, size(selector)])), code: size('.message-code-block code'), heading: size('.reply-table th'), sideways: thread.scrollWidth - thread.clientWidth };
      }, TEXT);
      const where = `${textSize} at ${viewport.width}x${viewport.height}`;
      assert.deepEqual(shown.text, Object.fromEntries(Object.keys(TEXT).map(name => [name, body])), where);
      assert.ok(Math.abs(shown.code - body * 13 / 14) < .1 && Math.abs(shown.heading - body * 12 / 14) < .1, `${where}: ${JSON.stringify(shown)}`);
      assert.equal(shown.sideways, 0, `${where} never scrolls sideways`);
    }
  }
}));

test('icons on dark surfaces are drawn, a link is not split by its copy button and a finished reply shows its time once', { timeout: 90_000 }, journey({
  entry: 'src/server.js', locale: 'zh-CN', state, model: { reply: () => '好的。' },
}, async ({ melo, openPage }) => {
  await melo.openChat('reading');
  const page = await openPage({ viewport: { width: 1320, height: 860 } });
  const drawn = async selector => {
    const icon = page.locator(`${selector} svg`);
    await icon.waitFor();
    assert.deepEqual(await icon.evaluate(node => { const { fill, stroke, color } = getComputedStyle(node.firstElementChild); return [fill, stroke === color, stroke !== 'rgb(0, 0, 0)']; }), ['none', true, true], selector);
  };
  await page.locator('.message.assistant').first().waitFor();

  // An idle conversation has no figures to repeat: only the resource ledger says zero.
  await page.locator('.composer-shell .atomic-button').click();
  await page.locator('#execution-war-room .war-resources').waitFor();
  assert.deepEqual(await page.locator('#execution-war-room [data-war-trace=calls]').allInnerTexts(), ['0']);
  await page.locator('[data-war-close]').click();

  await page.locator('.thread-scroll-region').evaluate(node => { node.scrollTop = 0; });
  await drawn('.thread-scroll-jump-button');
  assert.notEqual(await page.locator('.thread-scroll-jump-button').evaluate(node => getComputedStyle(node).backgroundImage), 'none', 'the arrow stays readable over the text');

  const link = page.locator('.reply-link').first(), copy = link.locator('[data-copy-link]');
  const line = () => link.evaluate(node => { const range = document.createRange(); range.setStartAfter(node); range.setEnd(node.nextSibling, 1); return range.getBoundingClientRect().left - node.querySelector('a').getBoundingClientRect().right; });
  assert.equal(await copy.evaluate(node => getComputedStyle(node).opacity), '0');
  assert.ok(await line() < 8, 'the sentence goes on right after the link');
  await link.locator('a').hover();
  assert.equal(await copy.evaluate(node => getComputedStyle(node).opacity), '1');
  await copy.hover();
  assert.equal(await copy.evaluate(node => getComputedStyle(node).opacity), '1', 'the button stays while the pointer moves to it');
  await page.mouse.move(2, 2);
  await copy.focus();
  await page.keyboard.press('Shift+Tab');
  assert.equal(await copy.evaluate(node => getComputedStyle(node).opacity), '1', 'the keyboard reaches it too');

  await page.locator('.thread-scroll-jump-button').click();
  await page.locator('#composer').fill('再说一句');
  await page.locator('#composer').press('Enter');
  await page.locator('[data-execution-timing-run] .execution-timing').waitFor();
  await page.locator('.execution-timing-host .execution-timing').waitFor({ state: 'detached' });
  assert.equal(await page.locator('.execution-timing').count(), 1);
  const edges = await page.evaluate(() => {
    const replay = document.querySelector('.message-scene-replay'), range = document.createRange(); range.selectNodeContents(replay);
    return range.getBoundingClientRect().left - document.querySelector('[data-execution-timing-run]').getBoundingClientRect().left;
  });
  assert.ok(Math.abs(edges) < 4, `the replay button starts where the text around it starts: ${edges}`);

  await page.locator('[data-action=neural-group][data-group=projects]').click();
  await page.locator('.reading-sidebar [data-action=open-view][data-view=projects]').first().click();
  await drawn('.project-empty-hero__icon');
}));

const MARKED = '开头一句。\n\n# 大标题\n\n正文 **重点** 之后。\n\n### 小标题 `code`\n\n1. **第一项 `a * b`**：说明\n2. [**链接**](https://example.com/a__b__c)\n\n**<img src=x onerror="window.unsafe=1">** <strong onclick="window.unsafe=1">原文</strong>';
const marked = { chats: [{ id: 'marked', source: 'desktop', title: '排版', agentId: 'main', messages: [
  { id: 'q', role: 'user', content: '问题', createdAt: at }, { id: 'a', role: 'assistant', content: MARKED, createdAt: at }] }], projects: [], settings: { activeView: 'chat', selectedChatId: 'marked' } };

test('a reply has real headings and bold text at every text size, and its text never becomes markup', { timeout: 90_000 }, journey({
  entry: 'src/server.js', locale: 'zh-CN', state: marked, model: { reply: () => '好的。' },
}, async ({ melo, openPage }) => {
  await melo.openChat('marked');
  const page = await openPage({ viewport: { width: 1320, height: 860 } });
  const bubble = page.locator('.message.assistant .message-bubble');
  for (const [textSize, body] of Object.entries(SIZES)) {
    await melo.post('/api/settings/local', { preferences: { textSize } });
    await page.reload();
    await page.locator(`html[data-melo-text-size=${textSize}] .message.assistant h2`).waitFor();
    const shown = await bubble.evaluate(node => {
      const style = selector => getComputedStyle(node.querySelector(selector)), px = value => parseFloat(value);
      return { h2: px(style('h2').fontSize), h3: px(style('h3').fontSize), above: px(style('h2').marginTop), below: px(style('h2').marginBottom), paragraph: px(style('p').marginBottom),
        weight: Number(style('p strong').fontWeight), apart: style('p strong').color !== style('p').color, link: style('a strong').color === style('a').color };
    });
    assert.ok(shown.h2 > shown.h3 && shown.h3 > body, `${textSize}: ${JSON.stringify(shown)}`);
    assert.ok(shown.above > shown.below * 1.5 && shown.above > shown.paragraph * 1.5, `${textSize} keeps a heading with the text under it: ${JSON.stringify(shown)}`);
    assert.ok(shown.weight >= 600 && shown.apart && shown.link, JSON.stringify(shown));
  }
  assert.deepEqual(await bubble.locator('strong').allInnerTexts(), ['重点', '第一项 a * b', '链接', '<img src=x onerror="window.unsafe=1">']);
  assert.equal(await bubble.locator('strong code').innerText(), 'a * b');
  assert.equal(await bubble.locator('a').getAttribute('href'), 'https://example.com/a__b__c');
  assert.deepEqual([await bubble.locator('img,[onclick]').count(), await page.evaluate(() => window.unsafe)], [0, undefined]);
  const copied = await bubble.getAttribute('data-copy-text');
  assert.equal(copied, replyPlainText(MARKED));
  assert.doesNotMatch(copied, /\*\*|^#/m);
}));
