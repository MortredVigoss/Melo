import test from 'node:test';
import assert from 'node:assert/strict';
import { FIXTURE_MODEL } from '../../src/testSupport/e2e/modelFixture.js';
import { journey } from '../../src/testSupport/e2e/journey.js';

const STOPPED = '写一个很长的故事', SHORTER = '算了，写一句话就好', AFTER_RESTART = '再写一句';
const ANSWERS = { [SHORTER]: '月亮出来了。', [AFTER_RESTART]: '星星也出来了。' };
const rest = Promise.withResolvers();

// A new user's first visit, all of it in the interface: nothing saved, connect a
// model, send, stop the reply partway, send again. After a restart the chat and
// the connection are still there.
test('a new user connects a model, stops a reply, sends again and finds the chat after a restart', { timeout: 90_000 }, journey({
  entry: 'src/server.js', connected: false, locale: 'zh-CN',
  model: { reply: request => request.userText === STOPPED ? { stream: ['从前有一座', rest.promise, '山。'] } : ANSWERS[request.userText] },
}, async ({ melo, model, openPage }) => {
  const fresh = await melo.bootstrap();
  assert.deepEqual([fresh.chats, fresh.settings.config.llmConnections.profiles, fresh.settings.config.hasCredentials], [[], [], false]);
  let page = await openPage();
  const send = async text => {
    const composer = page.locator('#composer');
    await composer.fill(text);
    await composer.press('Enter');
  };
  const answered = async text => {
    await page.locator('.message.assistant:not(.is-streaming)').filter({ hasText: text }).waitFor();
    await page.locator('[data-action=stop-send]').waitFor({ state: 'detached' });
  };

  await page.locator('[data-action=neural-group][data-group=system]').click();
  await page.locator('.reading-sidebar [data-action=open-view][data-view=model]').click();
  const connection = page.locator('[data-llm-connections]');
  await connection.locator('[data-rail-method=api-key]').click();
  await connection.locator('[data-action=llm-new-provider]').selectOption('custom');
  for (const [name, value] of [['name', 'First model'], ['baseUrl', model.baseUrl], ['apiKey', 'fixture-key'], ['model', FIXTURE_MODEL]]) await connection.locator(`[name=${name}]`).fill(value);
  await connection.locator('[data-action=llm-save]').click();
  await connection.locator('[data-saved-key]').waitFor();
  await connection.locator('[data-action=llm-activate]').click();
  await connection.locator('[data-action=llm-activate][aria-pressed=true]').waitFor();

  await page.locator('.reading-sidebar [data-action=new-chat]').click();
  await send(STOPPED);
  await page.locator('.message.assistant.is-streaming').filter({ hasText: '从前有一座' }).waitFor();
  await page.locator('[data-action=stop-send]').click();
  await page.locator('[data-action=stop-send]').waitFor({ state: 'detached' });
  await page.locator('.message.user').filter({ hasText: STOPPED }).waitFor();
  assert.equal(await page.locator('#composer').inputValue(), '', 'a stopped message does not come back as a draft');
  // The model could now finish. A stop that only changed the page would save this reply.
  rest.resolve();

  await send(SHORTER);
  await answered(ANSWERS[SHORTER]);
  assert.ok(model.turns().at(-1).body.messages.some(message => message.role === 'user' && message.content === STOPPED), 'the model still sees the stopped message');

  await page.close();
  await melo.restart();
  page = await openPage();
  await page.locator('.reading-sidebar [data-action=open-chat]').click();
  await answered(ANSWERS[SHORTER]);
  const shown = await page.locator('.message').evaluateAll(rows => rows.map(row => [row.classList.contains('user') ? 'user' : 'assistant', row.querySelector('.message-bubble')?.textContent.trim()]));
  const conversation = [['user', STOPPED], ['user', SHORTER], ['assistant', ANSWERS[SHORTER]]];
  assert.deepEqual(shown, conversation, 'the restarted app shows the whole conversation, without the stopped reply');

  await send(AFTER_RESTART);
  await answered(ANSWERS[AFTER_RESTART]);
  assert.deepEqual(model.turns().map(request => request.userText), [STOPPED, SHORTER, AFTER_RESTART]);
  const { chats, activeChat } = await melo.bootstrap();
  assert.equal(chats.length, 1);
  assert.deepEqual(activeChat.messages.map(message => [message.role, message.content]), [...conversation, ['user', AFTER_RESTART], ['assistant', ANSWERS[AFTER_RESTART]]]);
}));
