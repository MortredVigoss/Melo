import test from 'node:test';
import assert from 'node:assert/strict';
import { journey } from '../../src/testSupport/e2e/journey.js';

const TEXTS = ['第一件事', '第二件事', '第三件事'], ASK = '过一会儿提醒我', SET = '都记下了。';
const reply = ({ toolResults, userText }) => toolResults.length ? SET
  : { toolCalls: (userText === ASK ? TEXTS : TEXTS.slice(0, 1)).map(text => ({ name: 'reminder', arguments: { action: 'set', delaySeconds: 6, time: null, text, id: null } })) };

// The window stays open and is never reloaded. The reminders come due together,
// first in the conversation on screen, then in one that is not.
test('reminders that come due show at once, one by one, and stay marked until their conversation is opened', { timeout: 60_000 }, journey({
  entry: 'src/server.js', locale: 'zh-CN', model: { reply },
}, async ({ melo, openPage }) => {
  const chatId = await melo.openChat();
  const page = await openPage();
  const send = async () => { await page.locator('#composer').fill(ASK); await page.locator('#composer').press('Enter'); };
  const toast = text => page.locator('.kept-notices .ui-notice').filter({ hasText: text });
  const answered = count => page.waitForFunction(([text, wanted]) => [...document.querySelectorAll('.message.assistant:not(.is-streaming)')].filter(node => node.textContent.includes(text)).length === wanted, [SET, count]);

  await send();
  await answered(1);
  for (const text of TEXTS) {
    await page.locator('.message.assistant').filter({ hasText: `提醒：${text}` }).waitFor({ timeout: 12_000 });
    await toast(text).waitFor();
  }
  assert.equal(await page.locator('.kept-notices .ui-notice').count(), TEXTS.length, 'none takes the place of another');
  await page.locator('.live-runs').waitFor({ state: 'detached' });
  while (await page.locator('.kept-notices button').count()) await page.locator('.kept-notices button').first().click();

  await send();
  await answered(2);
  await page.locator('.reading-sidebar [data-action=new-chat]').click();
  await page.locator('.message.assistant').first().waitFor({ state: 'detached' });
  await toast(TEXTS[2]).waitFor({ timeout: 12_000 });
  const mark = page.locator('.live-runs.has-news .live-runs__toggle');
  await mark.waitFor();
  assert.match(await mark.innerText(), /1 段对话有新消息/);
  await mark.click();
  await page.locator(`.live-run.is-new [data-chat-id="${chatId}"]`).click();
  await page.locator('.message.assistant').filter({ hasText: `提醒：${TEXTS[2]}` }).last().waitFor();
  await page.locator('.live-runs').waitFor({ state: 'detached' });
  assert.deepEqual((await melo.get('/api/runs')).unread, []);
}));

// Coming back to the window makes the page look for itself. That must not make it miss what comes due right after.
test('a reminder that comes due just after the user came back shows at once', { timeout: 60_000 }, journey({
  entry: 'src/server.js', locale: 'zh-CN', model: { reply },
}, async ({ melo, openPage }) => {
  await melo.openChat();
  const page = await openPage();
  await page.locator('#composer').fill('提醒我一件事');
  await page.locator('#composer').press('Enter');
  await page.locator('.message.assistant:not(.is-streaming)').filter({ hasText: SET }).waitFor();
  await page.waitForTimeout(1_500);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.locator('.kept-notices .ui-notice').filter({ hasText: TEXTS[0] }).waitFor({ timeout: 8_000 });
}));
