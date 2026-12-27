import test from 'node:test';
import assert from 'node:assert/strict';
import { journey } from '../../src/testSupport/e2e/journey.js';

const at = new Date().toISOString();
const line = '这一段用来看正文的左右边缘，字数足够在每种宽度下都换行。'.repeat(4);
const WIDE = `${line}\n\n| ${'很长的列名'.repeat(4)} | 二 | 三 |\n| --- | --- | --- |\n| ${line} | 乙 | 丙 |\n\n\`\`\`js\nconst value = '${'x'.repeat(260)}';\n\`\`\`\n\n${line}`;
const title = '一段名字很长的对话，长到顶部这一行放不下全部的字，所以必须用省略号收住'.repeat(4);
const messages = Array.from({ length: 4 }, (_, i) => [{ id: `q${i}`, role: 'user', content: '问题', createdAt: at }, { id: `a${i}`, role: 'assistant', content: WIDE, createdAt: at }]).flat();
const state = { projects: [], settings: { activeView: 'chat', selectedChatId: 'wide' }, chats: [
  { id: 'wide', source: 'desktop', title, agentId: 'main', messages },
  { id: 'other', source: 'desktop', title: '另一段', agentId: 'main', messages: messages.slice(0, 2) }] };
const options = { entry: 'src/server.js', locale: 'zh-CN', state, model: { reply: () => '好的。' },
  // The composer at its fullest: a model that also offers thinking levels.
  capabilities: { reasoning: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'medium' } };

test('text and composer share one column with the figure beside it, and the conversation bar stays one row', { timeout: 90_000 }, journey(options, async ({ melo, openPage }) => {
  await melo.openChat('wide');
  const page = await openPage({ viewport: { width: 1440, height: 900 } });
  await page.locator('.message.assistant table').first().waitFor();
  for (const [width, height, textSize] of [[1440, 900, 'standard'], [1080, 700, 'small'], [1080, 610, 'larger'], [1728, 1000, 'larger'], [900, 660, 'large'], [560, 850, 'standard']]) {
    await melo.post('/api/settings/local', { preferences: { textSize } });
    await page.setViewportSize({ width, height });
    await page.reload();
    await page.locator(`html[data-melo-text-size=${textSize}] .message.assistant table`).first().waitFor();
    await page.locator('.message.assistant table').last().scrollIntoViewIfNeeded();
    const where = `${width}x${height} ${textSize}`;
    const wide = width >= 1080;
    // The page notices wide content in view a moment later; only the narrow layout reacts to it.
    await page.waitForFunction(expected => getComputedStyle(document.querySelector('.conversation-figure')).visibility === expected, wide ? 'visible' : 'hidden', { timeout: 5000 });
    const shown = await page.evaluate(() => {
      const box = selector => { const { left, right, top, bottom } = document.querySelector(selector).getBoundingClientRect(); return { left, right, top, bottom }; };
      const bar = [...document.querySelector('.reading-bar').children].filter(node => node.getClientRects().length).map(node => node.getBoundingClientRect());
      const thread = document.querySelector('.chat-thread'), scroll = document.querySelector('.thread-scroll-region');
      const texts = [...document.querySelectorAll('.message.assistant .message-bubble > *,.message.assistant .message-code-block')].map(node => node.getBoundingClientRect());
      return { composer: box('.composer-card'), figure: box('.conversation-figure'), thread: box('.chat-thread'), lane: parseFloat(getComputedStyle(thread).paddingRight),
        text: { left: Math.min(...texts.map(r => r.left)), right: Math.max(...texts.map(r => r.right)) },
        bar: { rows: Math.max(...bar.map(r => r.top)) < Math.min(...bar.map(r => r.bottom)), overlap: bar.some((r, i) => i && r.left < bar[i - 1].right - .5), right: Math.max(...bar.map(r => r.right)) },
        controls: [...document.querySelectorAll('.composer-bottom-left > *,.composer-bottom-right > *')].map(node => node.getBoundingClientRect()).filter(r => r.width).sort((a, b) => a.left - b.left).map(r => [r.left, r.right]),
        cut: document.querySelector('.thread-heading h1').scrollWidth > document.querySelector('.thread-heading h1').clientWidth,
        inPage: document.querySelectorAll('.page.is-chat h1').length, sideways: scroll.scrollWidth - scroll.clientWidth, top: box('.thread-scroll-region').top - box('.reading-bar').bottom };
    });
    const details = `${where}: ${JSON.stringify(shown)}`;
    assert.ok(shown.bar.rows && !shown.bar.overlap && shown.bar.right <= width && shown.cut, details);
    assert.equal(shown.inPage, 0, 'the name is shown once');
    assert.ok(shown.top < 20, `the text starts right under the bar, ${details}`);
    assert.equal(shown.sideways, 0, details);
    assert.ok(shown.controls.every(([left, right], i) => left >= shown.composer.left && right <= shown.composer.right && (!i || left >= shown.controls[i - 1][1] - 1)), details);
    if (!wide) continue;
    assert.ok(Math.abs(shown.text.left - shown.composer.left) < 2 && Math.abs(shown.text.right - shown.composer.right) < 2, details);
    assert.ok(shown.lane > 150 && shown.composer.right <= shown.thread.right - shown.lane + 1, `the figure has its own lane, ${details}`);
    assert.ok(shown.figure.left + (shown.figure.right - shown.figure.left) * .2 > shown.composer.right, `the drawn part of the figure stays off the text, ${details}`);
  }
}));

test('conversation files open under the bar, close from the keyboard or a click elsewhere, and never come back by themselves', { timeout: 60_000 }, journey(options, async ({ melo, openPage }) => {
  await melo.openChat('wide');
  const page = await openPage({ viewport: { width: 1080, height: 700 } });
  const files = page.locator('.chat-files-panel'), control = files.locator('summary'), panel = files.locator('.chat-files');
  await control.focus();
  await page.keyboard.press('Enter');
  // The browser opens <details> before the toggle handler promotes and positions the panel.
  const floating = files.locator('.chat-files:popover-open');
  await floating.waitFor();
  const [box, bar] = [await panel.boundingBox(), await page.locator('.reading-bar').boundingBox()];
  assert.ok(box.y >= bar.y + bar.height - 4 && box.x >= 0 && box.x + box.width <= 1080 && box.y + box.height <= 700, JSON.stringify({ box, bar }));
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'hidden' });
  assert.ok(await control.evaluate(node => node === document.activeElement), 'focus returns to the control');
  await control.click();
  await floating.waitFor();
  await page.locator('.chat-more > summary').click();
  await panel.waitFor({ state: 'hidden' });
  await page.locator('[data-action=delete-active-chat]').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.rail-history .rail-row', { hasText: '另一段' }).click();
  await page.locator('.thread-heading h1', { hasText: '另一段' }).waitFor();
  assert.equal(await files.getAttribute('open'), null);
  await page.locator('[data-action=neural-back]').click();
  await page.locator('.neural-chat-home').waitFor();
  assert.equal(await page.locator('.thread-heading,.thread-actions').count(), 0, 'the overview has no conversation in its bar');
}));

test('a Mac notification can open a conversation missing from the window snapshot', { timeout:60_000 }, journey(options, async ({melo,openPage})=>{
  await melo.openChat('wide');
  const page=await openPage({viewport:{width:760,height:668}});
  const selection=id=>page.locator(`[data-action=save-chat-as-skill][data-chat-id="${id}"]`).waitFor({state:'attached'});
  await selection('wide');
  const id=(await melo.post('/api/chats',{projectId:null,mode:'chat'})).activeChat.id;
  await melo.openChat('wide');
  assert.equal(await page.evaluate(chatId=>!window.dispatchEvent(new CustomEvent('melo-open-chat',{cancelable:true,detail:{chatId}})),id),true);
  await selection(id);
  assert.equal((await melo.bootstrap()).activeChat.id,id);
}));
