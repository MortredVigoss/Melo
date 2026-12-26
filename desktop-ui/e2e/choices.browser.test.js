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
const internal = { interpretation: ({ userText }) => reading(JSON.parse(userText).message === GOAL ? { restrictions: [{ limit: 'noNetwork', quote: '不要联网', standing: false }] } : {}) };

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
  assert.deepEqual((await choices().allInnerTexts()).map(text => text.replace(/\s+/g, ' ').trim()), [`1 ${BOTH_WAYS}`, `2 ${ONE_WAY} 推荐 能去的地方更多`]);
  assert.ok((await page.locator('.message.assistant').last().innerText()).includes(QUESTION));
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

const PLAN = '给我三个整理照片的方案，先别动手', PLANS = ['按时间分', '按地点分', '按人物分'];
const TEXT = PLANS.map((name, index) => `${index + 1}. ${name}：新建 photos.md 说明`).join('\n');
const OFFER = { name: 'ask_user', arguments: { question: '用哪个方案？', plans: true, options: PLANS.map((label, index) => ({ label, detail: null, recommended: index === 1 || null })) } };
const readings = [];
const DO = name => ({ name: 'file_write', arguments: { path: 'photos.md', content: name } });

// The user wants plans first. The chosen one is carried out at once: "先别动手" held only until then.
test('plans end with numbered answers; one is carried out when it is tapped, or with conditions of the user', { timeout: 120_000 }, journey({
  entry: 'src/server.js', locale: 'zh-CN', env: { MELO_INTERPRETATION: 'restrictions=model,continuation=model' },
  model: {
    // Written without its plans, the question goes back to the model.
    reply: ({ userText, toolResults }) => userText.startsWith(PLAN) ? toolResults.length ? { text: TEXT, toolCalls: [OFFER] } : { toolCalls: [OFFER] }
      : toolResults.length ? `${userText}：整理好了。\n[DONE: photos.md]` : { toolCalls: [DO(userText)] },
    internal: { interpretation: ({ userText }) => {
      const { message, question } = JSON.parse(userText);
      readings.push([message, question?.offered]);
      return reading(message.startsWith(PLAN) ? { restrictions: [{ limit: 'writeFiles', quote: '先别动手', standing: false }] } : { continuesPrevious: Boolean(question) });
    } },
  },
}, async ({ melo, model, openPage }) => {
  const chatId = await melo.openChat(), file = join(melo.home, 'workspaces', 'chats', chatId, 'photos.md');
  const page = await openPage(), composer = page.locator('#composer');
  const ask = async text => { await composer.fill(text); await composer.press('Enter'); await page.locator('.message-choices.is-question').waitFor(); };
  const allow = async () => {
    await page.locator('.file-safety-shell [data-action=file-safety-allow][data-scope=once]').click();
    await page.waitForFunction(() => !document.querySelector('[data-action=stop-send]') && !document.querySelector('.message-choices.is-question'));
  };
  await ask(PLAN);
  assert.match(model.turns()[1].toolResults[0].output, /not written out/);
  assert.match(await page.locator('.message.assistant').last().innerText(), /按时间分[\s\S]*按地点分[\s\S]*按人物分[\s\S]*用哪个方案/);
  await page.screenshot({ path: `${PICTURES}plans.png` });
  await page.locator('.message-choice').nth(1).click();
  await allow();
  assert.equal(await readFile(file, 'utf8'), PLANS[1], 'the plan was carried out in the turn of the tap');

  await ask(`${PLAN}，再来一次`);
  await composer.fill('不要动原图');
  await page.locator('.message-choice-extend').nth(0).click();
  await page.locator('.message-choice-extend').nth(2).click();
  assert.equal(await composer.inputValue(), '3 + 不要动原图', 'the number goes in front of what was written, and the last one counts');
  await page.waitForFunction(() => document.activeElement?.id === 'composer');
  await page.screenshot({ path: `${PICTURES}plans-condition.png` });
  await composer.press('Enter');
  await allow();
  assert.equal(await readFile(file, 'utf8'), '3 + 不要动原图');
  assert.deepEqual(readings.at(-1), ['3 + 不要动原图', PLANS.map((name, index) => `${index + 1}. ${name}`)], 'whoever reads the message knows what the number stands for');
  const sent = JSON.stringify(model.turns().at(-1).body);
  assert.match(sent, /by number: 1\. 按时间分 \| 2\. 按地点分 \| 3\. 按人物分/);
  assert.equal(await page.locator('.message-choices.is-question').count(), 0, 'and nothing is asked again');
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
