import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { journey } from '../../src/testSupport/e2e/journey.js';

const PICTURES = fileURLToPath(new URL('../../.tmp/e2e/choices-pages/', import.meta.url));
const GOAL = '把周末的行程写进 plan.md，不要联网', QUESTION = '两小时是单程，还是来回一共？';
const ONE_WAY = '单程两小时', BOTH_WAYS = '来回一共两小时';
const WRITE = { name: 'file_write', arguments: { path: 'plan.md', content: '周六出发' } };
const ASK = { name: 'ask_user', arguments: { question: QUESTION, plans: null, options: [{ label: BOTH_WAYS, detail: null, recommended: null }, { label: ONE_WAY, detail: '能去的地方更多', recommended: true }] } };
const MORE = '把 plan.md 删掉', THANKS = '谢谢';
const said = (request, text) => JSON.stringify(request.body).includes(text);
const reading = fields => JSON.stringify({ taskType: 'writing', risk: 'normal', restrictions: [], requestedEffects: [], needsCurrentData: false, continuesPrevious: false,
  replyLanguage: 'zh', refersToPreviousAttachment: false, linksToRead: [], imageAction: 'none', imageCount: null, ...fields });

const held = Promise.withResolvers();
function reply(request) {
  const { userText, toolResults } = request;
  if (userText === GOAL) return { toolCalls: [toolResults.length ? ASK : WRITE] };
  // The answering turn first tries to do the same again, as a model may.
  if (userText.includes('ask the user') || said(request, 'You had asked the user a question')) {
    if (!toolResults.length) return { toolCalls: [WRITE] };
    return { stream: [`行程按“${ONE_WAY}”定好了，写在 plan.md。\n[DONE: 写好 plan.md]\n[NEXT: ${MORE}`, held.promise, ` | ${THANKS}]`] };
  }
  if (userText === MORE) return toolResults.length ? '没有删除。' : { toolCalls: [{ name: 'file_delete', arguments: { paths: ['plan.md'], reason: null } }] };
  return '不客气。';
}
const OFFLINE = { limit: 'noNetwork', quote: '不要联网', standing: false };
// The reader is asked again for the answer, and finds the limit in what the user had said before.
const internal = { interpretation: ({ userText }) => reading([GOAL, ONE_WAY].includes(JSON.parse(userText).message) ? { restrictions: [OFFLINE] } : {}) };

// Work first, then a question; Melo is killed; the answer is tapped in a new process.
test('a question keeps the work done before it, across a restart, and its answers grant nothing', { timeout: 120_000 }, journey({
  entry: 'src/server.js', locale: 'zh-CN', model: { reply, internal }, env: { MELO_INTERPRETATION: 'restrictions=model,continuation=model' },
}, async ({ melo, model, openPage }) => {
  await mkdir(PICTURES, { recursive: true });
  const chatId = await melo.openChat(), file = join(melo.home, 'workspaces', 'chats', chatId, 'plan.md');
  let page = await openPage();
  await page.locator('#composer').fill(GOAL);
  await page.locator('#composer').press('Enter');
  await page.locator('.file-safety-shell [data-action=file-safety-allow][data-scope=once]').click();
  const choices = () => page.locator('.message-choices .message-choice');
  await page.locator('.message-choices.is-question').waitFor();
  assert.deepEqual((await choices().allInnerTexts()).map(text => text.replace(/\s+/g, ' ').trim()), [BOTH_WAYS, `${ONE_WAY} 推荐 能去的地方更多`]);
  const order = await page.locator('.message.assistant').last().evaluate(message => ['.message-bubble', '.message-choices', '.model-receipt', '.message-actions'].map(part => message.querySelector(part)?.getBoundingClientRect().top));
  assert.ok(order.every((top, index) => !index || top > order[index - 1]), `the answers stand below the question, before the records: ${order}`);
  assert.ok((await page.locator('.message.assistant .message-bubble').last().innerText()).includes(QUESTION));
  await page.screenshot({ path: `${PICTURES}question.png` });
  const written = (await stat(file)).mtimeMs, records = join(melo.home, 'desktop/pending-questions');
  assert.deepEqual(await readdir(records), [`${chatId}.json`]);

  await melo.kill();
  await page.close();
  await melo.restart();
  await melo.openChat(chatId);
  page = await openPage();
  await page.locator('#composer').fill('草稿不动');
  await choices().nth(1).click();
  // While the last line arrives it is never shown, and the old answers are gone.
  await page.locator('.message.assistant.is-streaming').getByText('定好了').waitFor();
  assert.equal(await page.locator('.message-choices').count(), 0);
  assert.doesNotMatch(await page.locator('.message-list').innerText(), /NEXT|DONE|删掉/);
  held.resolve();
  await page.locator('.message-choices.is-next').waitFor();
  assert.deepEqual(await choices().allInnerTexts(), [MORE, THANKS]);
  assert.equal(await page.locator('#composer').inputValue(), '草稿不动');
  await page.screenshot({ path: `${PICTURES}next.png` });
  assert.deepEqual((await melo.bootstrap()).activeChat.messages.filter(row => row.role === 'user').map(row => row.content), [GOAL, ONE_WAY], 'the answer is an ordinary message');
  assert.equal((await stat(file)).mtimeMs, written, 'the file was not written again');
  assert.deepEqual(await readdir(records), [], 'the record goes once an answer was delivered');
  const answering = model.turns().at(-1);
  assert.match(answering.toolResults[0].output, /ALREADY_EXECUTED/);
  assert.ok(model.turns()[0].tools.includes('ask_user') && !answering.tools.includes('web_search'), 'the limit of the first message holds for a tapped answer');
  const { completion } = (await melo.bootstrap()).activeChat.messages.at(-1).metadata;
  assert.deepEqual([completion.outcome, completion.task.original], ['completed', `${GOAL}\n${ONE_WAY}`], 'the work of the first turn stands behind the answer');

  // A suggestion is only a message: the approval card still comes, and refusing it leaves the file.
  await choices().first().click();
  await page.locator('.file-safety-shell').waitFor();
  assert.equal(await page.locator('.message-choices').count(), 0);
  await page.locator('[data-action=file-safety-deny]').click();
  await page.waitForFunction(() => !document.querySelector('[data-action=stop-send]'));
  assert.equal(await readFile(file, 'utf8'), '周六出发');
}));

const LONG = '讲讲这条路线', DAYS = Array.from({ length: 30 }, (_, day) => `第 ${day + 1} 站：先走一段山路，再沿着湖边骑行，傍晚回到镇上。`).join('\n\n');
const LAST = `就这些。\n[NEXT: ${MORE} | ${THANKS}]`, REST = Promise.withResolvers();

test('what to say next comes into view after a long answer, unless the user is reading further up', { timeout: 120_000 }, journey({
  entry: 'src/server.js', locale: 'zh-CN',
  model: { reply: ({ userText }) => userText === LONG ? `${DAYS}\n\n${LAST}` : userText === THANKS ? DAYS.slice(0, 200) : { stream: [`${DAYS}\n\n`, REST.promise, LAST] } },
}, async ({ melo, openPage }) => {
  await melo.openChat();
  const page = await openPage(), composer = page.locator('#composer');
  await page.setViewportSize({ width: 1100, height: 700 });
  const place = () => page.evaluate(() => {
    const view = document.querySelector('.thread-scroll-region'), area = view.getBoundingClientRect(), last = [...document.querySelectorAll('.message-choice')].at(-1)?.getBoundingClientRect();
    return { top: Math.round(view.scrollTop), shown: Boolean(last && last.top >= area.top && last.bottom <= area.bottom) };
  });
  const send = async text => { await composer.fill(text); await composer.press('Enter'); };
  const settled = async () => { await page.locator('.message-choices.is-next').waitFor(); await page.waitForTimeout(1500); return place(); };
  // The whole answer arrives at once, when the page has just moved down to the message before it.
  await send(THANKS);
  await page.locator('.message.assistant:not(.is-streaming) .message-actions').waitFor();
  await send(LONG);
  assert.equal((await settled()).shown, true, JSON.stringify(await place()));
  await page.screenshot({ path: `${PICTURES}next-long.png` });

  await send('再讲一遍');
  await page.locator('.message.assistant.is-streaming').getByText('第 30 站').waitFor();
  await page.locator('.thread-scroll-region').hover();
  await page.mouse.wheel(0, -900);
  await page.waitForTimeout(800);
  const reading = await place();
  REST.resolve();
  assert.deepEqual(await settled(), { top: reading.top, shown: false }, 'the page stays where the user reads');
}));

const TASK = '每周整理一次相册。', CREATE = { action: 'create', title: '整理相册', instructions: TASK, repeat: 'daily', at: '09:00', commands: [], weekdays: null, everyMinutes: null, id: null };
const PICK = { name: 'ask_user', arguments: { question: '按时间还是按地点整理？', plans: null, options: [{ label: '按时间', detail: null, recommended: null }, { label: '按地点', detail: null, recommended: null }] } };

test('a scheduled run that asks waits for the answer once and then keeps its times', { timeout: 120_000 }, journey({
  entry: 'src/server.js', locale: 'zh-CN',
  model: { reply: ({ userText, toolResults }) => userText === '按地点' ? '按地点整理好了。' : userText === TASK ? { toolCalls: [PICK] }
    : toolResults.length ? '安排好了。' : { toolCalls: [{ name: 'scheduled_task', arguments: CREATE }] } },
}, async ({ melo, openPage }) => {
  const stored = async () => (await melo.get('/api/scheduled-tasks')).tasks[0];
  await melo.openChat();
  const page = await openPage();
  await page.locator('#composer').fill('每天整理一次相册');
  await page.locator('#composer').press('Enter');
  await page.locator('[data-schedule-request]').getByRole('button', { name: '创建', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('[data-action=stop-send]'));
  await page.locator('[data-action=neural-group][data-group=system]').click();
  await page.locator('.neural-branch[data-section=schedules]').click();
  await page.locator('[data-task-action=run]').click();
  await page.locator('[data-schedule-status=waiting]').waitFor({ timeout: 20_000 });
  const waiting = await stored();
  assert.deepEqual([waiting.status, waiting.runs[0].outcome, waiting.runs.length], ['waiting', 'needs_user', 1]);
  await page.screenshot({ path: `${PICTURES}schedule.png` });

  await melo.openChat(waiting.chatId);
  await page.reload();
  await page.locator('.message-choice').getByText('按地点').click();
  await page.getByText('按地点整理好了。').waitFor();
  await page.waitForFunction(() => !document.querySelector('[data-action=stop-send]'));
  const settled = await stored();
  assert.deepEqual([settled.status, settled.runs.length], ['ready', 1]);
  assert.ok(settled.nextRunAt > Date.now());
}));
