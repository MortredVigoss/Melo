import test from 'node:test';
import assert from 'node:assert/strict';
import { journey } from '../src/testSupport/e2e/journey.js';

// Everything that began with "/" was read as a command. A message that begins with the path of a file was refused
// as an unknown one and never reached the Agent (2026-12-26). No command has a slash in its name.
test('a message that begins with a file path is sent; an unknown command still is not', { timeout: 60_000 }, journey({
  entry: 'src/server.js', locale: 'zh-CN', model: { reply: () => '读过了。' },
}, async ({ melo, model, openPage }) => {
  await melo.openChat();
  const page = await openPage();
  const composer = page.locator('#composer');
  const asked = () => model.requests.filter(request => request.kind !== 'other').length;

  await composer.fill('/nonsense 你好');
  await composer.press('Enter');
  await page.getByText('没有这个命令').waitFor({ timeout: 10_000 });
  assert.equal(asked(), 0);
  assert.equal((await melo.bootstrap()).activeChat.messages.length, 0);

  await composer.fill('/Users/me/notes.txt 总结一下');
  await composer.press('Enter');
  await page.getByText('读过了。').first().waitFor({ timeout: 20_000 });
  // A streamed preview can appear before the assistant message has been committed.
  await page.locator('[data-action=stop-send]').waitFor({ state: 'detached' });
  const { messages } = (await melo.bootstrap()).activeChat;
  assert.deepEqual(messages.map(message => message.role), ['user', 'assistant']);
  assert.deepEqual([messages[0].content, messages.at(-1).content], ['/Users/me/notes.txt 总结一下', '读过了。']);
}));
