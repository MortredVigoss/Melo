import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { journey } from '../../src/testSupport/e2e/journey.js';

const PICTURES = fileURLToPath(new URL('../../.tmp/e2e/service-failure/', import.meta.url));
const FILE = 'notes.txt', SHORT = '写 first', LONG = '写 second';
let refusals = 0;
// The file is written in the first round. The round after it meets a service that is overloaded once, or out of quota.
function reply({ userText, toolResults }) {
  if (!toolResults.length) return { toolCalls: [{ name: 'file_write', arguments: { path: FILE, content: userText === SHORT ? 'first' : 'second' } }] };
  if (userText === LONG) return { status: 429, error: { code: 'insufficient_quota' } };
  return refusals++ ? '写好了。' : { status: 503, error: { type: 'server_error' } };
}

test('a service that fails for a moment goes unnoticed, and one that fails for good leaves a list of what was done', { timeout: 90_000 }, journey({
  entry: 'src/server.js', locale: 'zh-CN', model: { reply },
}, async ({ melo, model, openPage }) => {
  await mkdir(PICTURES, { recursive: true });
  const chatId = await melo.openChat(), path = join(melo.home, 'workspaces', 'chats', chatId, FILE);
  const page = await openPage();
  const send = async text => { await page.locator('#composer').fill(text); await page.locator('#composer').press('Enter'); };
  const allow = text => page.locator('.file-safety-shell').filter({ hasText: text }).locator('[data-action=file-safety-allow][data-scope=once]').click();

  await send(SHORT);
  await allow('first');
  await page.locator('.message.assistant:not(.is-streaming)').filter({ hasText: '写好了。' }).waitFor();
  assert.equal(await readFile(path, 'utf8'), 'first');
  assert.equal(model.turns().length, 3, 'the write, the refusal, and the same request again');
  assert.equal(await page.locator('.file-safety-shell').count(), 0, 'the change is not asked for again');

  await send(LONG);
  await allow('second');
  const list = page.locator('.tool-trace-calls');
  await list.waitFor();
  assert.equal(await readFile(path, 'utf8'), 'second');
  assert.equal(model.turns().length, 5, 'without quota the request is not sent again');
  const words = await list.innerText();
  assert.match(words, /这一轮已经执行的操作/);
  assert.match(words, /notes\.txt · 已完成/);
  assert.doesNotMatch(words, /file_write/);
  await page.screenshot({ path: `${PICTURES}page.png` });
}));
