import test from 'node:test';
import assert from 'node:assert/strict';
import { journey } from '../src/testSupport/e2e/journey.js';

const ANSWER = '好的，已回答。';

// A → B → C → back to A in one chat: thin topic markers appear, the return links
// back to where the topic started, and every turn sends the same instructions
// (the cacheable prefix), including the turn routed to web search.
test('topic markers follow the conversation and the instructions stay a stable prefix', { timeout: 120_000 }, journey({
  entry: 'src/server.js', locale: 'zh-CN', model: { reply: () => ANSWER },
}, async ({ melo, model, openPage }) => {
  await melo.openChat();
  const page = await openPage();
  const composer = page.locator('#composer');
  await composer.waitFor();
  const questions = ['帮我写一个 Python 爬虫，抓取豆瓣电影 Top250 的片名和评分', '爬虫遇到 403 怎么办', '明天北京天气怎么样', '推荐几本科幻小说', '那个爬虫怎么加代理'];
  for (const [index, question] of questions.entries()) {
    await composer.fill(question);
    await composer.press('Enter');
    // A committed reply can render while the stream is still settling.
    // The next question must start a turn, not amend the preceding one.
    await page.waitForFunction(count => document.querySelectorAll('.message.assistant:not(.is-streaming)').length >= count
      && !document.querySelector('[data-action=stop-send]'), index + 1, { timeout: 20_000 });
  }
  const dividers = await page.locator('.topic-divider').allInnerTexts();
  assert.deepEqual(dividers.map(text => text.trim()), ['话题：明天北京天气怎么样', '话题：推荐几本科幻小说', '回到话题：帮我写一个 Python 爬虫，抓取…']);
  await page.locator('[data-action=jump-to-topic]').click();
  await page.locator('.message.is-highlighted').filter({ hasText: 'Top250' }).waitFor();

  const checks = model.requests.filter(request => request.kind === 'check');
  assert.ok(checks.length > 0);
  assert.ok(checks.every(request => !request.tools.length), 'checks cannot execute tools');
  assert.deepEqual(model.turns().map(request => request.userText), questions);
  assert.equal(new Set(model.turns().map(request => request.instructions)).size, 1, 'every turn sends the same instructions');
}));
