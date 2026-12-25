import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { journey } from '../../src/testSupport/e2e/journey.js';

const FILE = 'notes.txt', LONG = '写一份很长的总结', WRITE = '把结果存成文件', STOPPED = '再写一份';
const rest = Promise.withResolvers();
function reply({ userText, toolResults }) {
  if (userText === LONG) return { stream: ['总结的开头，', rest.promise, '总结的结尾。'] };
  if (userText === STOPPED) return { stream: ['不会写完', new Promise(() => {})] };
  return toolResults.length ? '已经存好了。' : { toolCalls: [{ name: 'file_write', arguments: { path: FILE, content: '结果' } }] };
}

// The completion check goes by what the tools really did. A plain answer gets the usual one.
function check({ userText }) {
  const { goal, observations } = JSON.parse(userText);
  const evidenceIds = observations.filter(row => row.ok && row.executed).map(row => row.id);
  if (!evidenceIds.length) return undefined;
  return JSON.stringify({ evaluationValid: true, needsEvaluation: false, turnKind: 'task', nextStep: '', decision: 'complete', reasonType: 'fulfilled', reason: 'Written.',
    requirements: [{ text: goal, kind: 'external_effect', status: 'met', evidenceIds }] });
}

// The window is closed while a reply is written. A second task starts meanwhile
// and waits for an approval. The list shows both, opens each one, and stops one.
test('closed windows, the list of running tasks, an approval that waited, and stop', { timeout: 90_000 }, journey({
  entry: 'src/server.js', locale: 'zh-CN', model: { reply, internal: { check } },
}, async ({ melo, openPage }) => {
  let page = await openPage();
  const send = async text => { await page.locator('#composer').fill(text); await page.locator('#composer').press('Enter'); };
  const list = () => page.locator('.live-runs__toggle');
  const row = text => page.locator('.live-run').filter({ hasText: text });
  const openList = async () => { if (await list().getAttribute('aria-expanded') !== 'true') await list().click(); };

  const first = await melo.openChat();
  await page.reload();
  await send(LONG);
  await page.locator('.message.assistant.is-streaming').filter({ hasText: '总结的开头' }).waitFor();
  await page.close();
  assert.equal((await melo.get('/api/runs')).runs.length, 1, 'the task goes on without the window');

  // The window comes back and shows the reply where it is.
  page = await openPage();
  await list().waitFor();
  await openList();
  await row(LONG).locator('.live-run__open').click();
  await page.locator('.message.assistant.is-streaming').filter({ hasText: '总结的开头' }).waitFor();

  // A second conversation does not have to wait for the first.
  await page.locator('.reading-sidebar [data-action=new-chat]').click();
  await page.locator('.message.assistant').waitFor({ state: 'detached' });
  await send(WRITE);
  const card = () => page.locator('.file-safety-shell').filter({ hasText: FILE });
  await card().waitFor();
  await page.close();
  const waiting = (await melo.get('/api/runs')).runs.find(run => run.chatId !== first);
  assert.equal(waiting.status, 'waiting');
  const path = join(melo.home, 'workspaces', 'chats', waiting.chatId, FILE), onDisk = () => readFile(path, 'utf8').catch(error => error.code);
  assert.equal(await onDisk(), 'ENOENT');

  // The first task ends while no window is open; the second still waits for the user.
  rest.resolve();
  page = await openPage();
  await page.locator('.live-runs.is-waiting').waitFor();
  // It opens on the chat it was closed on, with the question still there.
  await card().locator('[data-action=file-safety-allow][data-scope=once]').click();
  await page.locator('.message.assistant:not(.is-streaming)').filter({ hasText: '已经存好了。' }).waitFor();
  assert.equal(await onDisk(), '结果');
  await page.locator(`[data-action=open-chat][data-chat-id="${first}"]`).first().click();
  await page.locator('.message.assistant:not(.is-streaming)').filter({ hasText: '总结的结尾。' }).waitFor();

  // Stop from the list.
  await send(STOPPED);
  await page.locator('.message.assistant.is-streaming').filter({ hasText: '不会写完' }).waitFor();
  await list().waitFor();
  await openList();
  await page.locator('[data-action=stop-live-run]').click();
  await list().waitFor({ state: 'detached' });
  assert.deepEqual((await melo.get('/api/runs')).runs, []);
  await page.locator('[data-action=stop-send]').waitFor({ state: 'detached' });
}));
