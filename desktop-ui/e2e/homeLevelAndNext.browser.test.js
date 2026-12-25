import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runJourney } from '../../src/testSupport/e2e/journey.js';

const PICTURES = fileURLToPath(new URL('../../.tmp/e2e/home-level-and-next/', import.meta.url));
const LEVEL = { responses: body => body.reasoning?.effort, 'chat-completions': body => body.reasoning_effort, chatgpt: body => body.reasoning?.effort };
const FIRST = '第一个问题', SECOND = '第二个问题', THIRD = '第三个问题', FOURTH = '第四个问题';

for (const [protocol, level] of Object.entries(LEVEL)) test(`the level picked on the home page reaches the ${protocol} request and stays with its conversation`, { timeout: 90_000 }, t => runJourney(`home-level-${protocol}`, {
  entry: 'src/server.js', locale: 'zh-CN', protocol, signal: t.signal, model: { reply: request => `回答${request.userText}`, internal: { interpretation: () => 'no reading' } },
  capabilities: { reasoning: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'medium' },
}, async ({ model, openPage }) => {
  await mkdir(PICTURES, { recursive: true });
  const page = await openPage();
  const summary = page.locator('.reasoning-picker > summary'), home = page.locator('.neural-chat-home');
  const pick = async name => { await summary.click(); await page.locator('.reasoning-picker .reading-options').getByRole('button', { name, exact: true }).click(); };
  const ask = async text => {
    await page.locator('#composer').fill(text);
    await page.locator('#composer').press('Enter');
    await page.locator('.message.assistant:not(.is-streaming)').filter({ hasText: `回答${text}` }).waitFor();
    await page.locator('[data-action=stop-send]').waitFor({ state: 'detached' });
    return level(model.turns().at(-1).body);
  };
  const newChat = async () => { await page.locator('.reading-sidebar [data-action=new-chat]').click(); await home.waitFor(); };

  await home.waitFor();
  await summary.getByText('思考 · 中').waitFor();
  await home.locator('[data-tier=medium]').first().waitFor({ state: 'attached' });
  assert.equal(await page.locator('.home-next').count(), 0, 'nothing to go on with yet');
  const usual = protocol === 'chatgpt' ? 'medium' : undefined;
  assert.equal(await ask(FIRST), usual, 'without a choice the request stays as it was');

  await newChat();
  await pick('最高');
  await summary.getByText('思考 · 最高').waitFor();
  await home.locator('[data-tier=max]').first().waitFor({ state: 'attached' });
  await page.screenshot({ path: `${PICTURES}${protocol}.png` });
  assert.equal(await ask(SECOND), 'xhigh');
  await summary.getByText('思考 · 最高').waitFor();
  // Checks and other background requests do not follow the user's level.
  assert.ok(model.requests.filter(request => request.kind !== 'turn').every(request => level(request.body) !== 'xhigh'));
  await pick('低');
  await summary.getByText('思考 · 低').waitFor();
  await page.locator('.conversation-figure[data-tier=low]').waitFor({ state: 'attached' });
  assert.equal(await ask(THIRD), 'low');

  await newChat();
  await summary.getByText('思考 · 中').waitFor();
  assert.equal(await ask(FOURTH), usual, 'a new conversation starts from the default again');
}));

test('the home page offers what waits, the last conversation and the next task of today', { timeout: 90_000 }, t => runJourney('home-next', {
  entry: 'src/server.js', locale: 'zh-CN', signal: t.signal, model: { reply: () => '好的。' },
  state: { chats: [{ id: 'older', title: '周末出行', agentId: 'main', createdAt: '2030-01-01T00:00:00.000Z', updatedAt: '2030-01-01T00:00:00.000Z',
    messages: [{ id: 'q', role: 'user', content: '去哪里', createdAt: '2030-01-01T00:00:00.000Z' }, { id: 'a', role: 'assistant', content: '去山里。', createdAt: '2030-01-01T00:00:00.000Z' }] }] },
}, async ({ openPage }) => {
  const page = await openPage();
  const item = kind => page.locator(`.home-next__item.is-${kind}`);
  await item('chat').getByText('周末出行').waitFor();
  assert.equal(await page.locator('.home-next__item').count(), 1);

  // A task that waits for an answer and one that is still to come, as the server lists them.
  const task = (id, title, status, nextRunAt) => ({ id, title, prompt: 'x', chatId: 'older', status, pausedFor: null, schedule: { kind: 'daily', time: '09:00', timeZone: 'UTC' }, nextRunAt, failures: 0, limits: { dayTokens: 1000 }, usage: { tokens: 0 }, commands: [], runningSince: null, waitsForChat: false, runs: [] });
  const noon = new Date().setHours(12, 0, 0, 0);
  await page.route('**/api/scheduled-tasks', route => route.fulfill({ json: { ok: true, tasks: [task('held', '整理下载', 'waiting', null), task('next', '晚间清单', 'ready', noon + 8 * 3_600_000)] } }));
  await page.clock.install({ time: noon });
  await page.reload();
  await item('waiting').getByText('整理下载').waitFor();
  await item('chat').waitFor();
  for (const width of [640, 1000, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const boxes = await page.locator('.home-next__item').evaluateAll(rows => rows.map(row => { const { left, right } = row.getBoundingClientRect(); return left >= 0 && right <= innerWidth && right > left; }));
    assert.ok(boxes.length && boxes.every(Boolean), `every item stays inside a window of ${width}`);
    await page.screenshot({ path: `${PICTURES}next-${width}.png` });
    const moved = await page.evaluate(() => {
      const row = document.querySelector('.home-next'), top = () => document.querySelector('.composer-card').getBoundingClientRect().top;
      const before = top(); row.style.display = 'none'; const without = top(); row.style.display = '';
      return Math.abs(before - without);
    });
    assert.ok(moved <= 1, `the row leaves the figure and the composer where they are at ${width}: ${moved}`);
  }
  await item('waiting').click();
  await page.locator('[data-schedule-status=waiting]').getByText('整理下载').waitFor();
  await page.locator('.reading-sidebar [data-action=new-chat]').click();
  await item('chat').click();
  await page.locator('.message.assistant').filter({ hasText: '去山里。' }).waitFor();
}));
