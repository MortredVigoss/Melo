import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { journey } from '../../src/testSupport/e2e/journey.js';

// The user asks for plans: they end with an answer to tap for each, and the chosen one is carried out at once.
const PICTURES = fileURLToPath(new URL('../../.tmp/e2e/choices-pages/', import.meta.url));
const OFFLINE = { limit: 'noNetwork', quote: '不要联网', standing: false };
const reading = fields => JSON.stringify({ taskType: 'writing', risk: 'normal', restrictions: [], requestedEffects: [], needsCurrentData: false, continuesPrevious: false,
  replyLanguage: 'zh', refersToPreviousAttachment: false, linksToRead: [], imageAction: 'none', imageCount: null, ...fields });

const PLAN = '给我三个整理照片的方案，先别动手', PLANS = ['按时间分', '按地点分', '按人物分'];
const TEXT = PLANS.map((name, index) => `${index + 1}. ${name}：新建 photos.md 说明`).join('\n');
const OFFER = { name: 'ask_user', arguments: { question: '用哪个方案？', plans: true, options: PLANS.map((label, index) => ({ label, detail: null, recommended: index === 1 || null })) } };
const readings = [];
const DO = name => ({ name: 'file_write', arguments: { path: 'photos.md', content: name } });

// The user wants plans first. The chosen one is carried out at once: "先别动手" held only until then.
test('plans end with an answer for each; one is carried out when it is tapped, or with conditions of the user', { timeout: 120_000 }, journey({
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
  await mkdir(PICTURES, { recursive: true });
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
  const conditioned = `${PLANS[2]} + 不要动原图`;
  assert.equal(await composer.inputValue(), conditioned, 'the answer goes in front of what was written, and the last one counts');
  await page.waitForFunction(() => document.activeElement?.id === 'composer');
  await page.screenshot({ path: `${PICTURES}plans-condition.png` });
  await composer.press('Enter');
  await allow();
  assert.equal(await readFile(file, 'utf8'), conditioned);

  // In the user's own words. No number is shown, yet whoever reads the message knows which one is the third.
  await ask(`${PLAN}，换个思路`);
  const third = '第三个，再加上不要动原图';
  await composer.fill(third);
  await composer.press('Enter');
  await allow();
  assert.equal(await readFile(file, 'utf8'), third);
  assert.deepEqual(readings.slice(-3).filter(([message]) => !message.startsWith(PLAN)), [conditioned, third].map(message => [message, PLANS.map((name, index) => `${index + 1}. ${name}`)]));
  const sent = JSON.stringify(model.turns().at(-1).body);
  assert.match(sent, /in this order: 1\. 按时间分 \| 2\. 按地点分 \| 3\. 按人物分/);
  assert.equal(await page.locator('.message-choices.is-question').count(), 0, 'and nothing is asked again');
}));

// Which limit a reader takes "先别动手" for is its own reading, and a model may forget to say that its answers are
// plans. Neither may cost the user the buttons, or the tap its effect.
const FIRST = '给我三个整理照片的方案，先别动手，不要联网';
const planFlow = ({ limit, plans }, check) => journey({
  entry: 'src/server.js', locale: 'zh-CN', env: { MELO_INTERPRETATION: 'restrictions=model,continuation=model' },
  model: {
    reply: ({ userText, toolResults }) => userText === FIRST ? { text: TEXT, toolCalls: [{ ...OFFER, arguments: { ...OFFER.arguments, plans } }] }
      : toolResults.length ? `${userText}：整理好了。\n[DONE: photos.md]` : { toolCalls: [DO(userText)] },
    // The tapped answer is read together with what the user said before it: there the network is still ruled out.
    internal: { interpretation: ({ userText }) => reading(JSON.parse(userText).message === FIRST ? { restrictions: [{ limit, quote: '先别动手', standing: false }, OFFLINE] }
      : { restrictions: [OFFLINE], continuesPrevious: true }) },
  },
}, async ({ melo, model, openPage }) => {
  const chatId = await melo.openChat(), page = await openPage();
  await page.locator('#composer').fill(FIRST);
  await page.locator('#composer').press('Enter');
  await page.locator('.message-choices.is-question').waitFor();
  assert.match(await page.locator('.message.assistant').last().innerText(), /按时间分[\s\S]*按地点分[\s\S]*按人物分[\s\S]*用哪个方案/);
  const asking = model.turns().at(-1);
  await page.locator('.message-choice').nth(1).click();
  await page.locator('.file-safety-shell [data-action=file-safety-allow][data-scope=once]').click();
  await page.waitForFunction(() => !document.querySelector('[data-action=stop-send]') && !document.querySelector('.message-choices.is-question'));
  assert.equal(await readFile(join(melo.home, 'workspaces', 'chats', chatId, 'photos.md'), 'utf8'), PLANS[1], 'the plan was carried out in the turn of the tap');
  const acting = model.turns().at(-1);
  assert.deepEqual([acting.tools.includes('file_write'), acting.tools.includes('web_search')], [true, false], 'only the limit that waited for the choice has ended');
  check?.(asking);
});

test('a user who rules out every tool still gets an answer to tap for each plan', { timeout: 120_000 }, planFlow({ limit: 'noTools', plans: true },
  asking => assert.deepEqual(asking.tools, ['ask_user'], 'and nothing else')));

test('a tapped plan is carried out even if the model did not mark its answers as plans', { timeout: 120_000 }, planFlow({ limit: 'writeFiles', plans: null }));
