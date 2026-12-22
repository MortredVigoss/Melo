import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { journey } from '../src/testSupport/e2e/journey.js';

const FILES = ['a.txt', 'b.txt'];

for (let run = 1; run <= 3; run++) test(`${run} task file consent: one visible scope approval covers two actual writes`, { timeout: 90_000 }, journey({
  entry: 'src/server.js', locale: 'en', model: {
    reply: ({ toolResults }) => toolResults.length < FILES.length
      ? { toolCalls: [{ name: 'file_write', arguments: { path: FILES[toolResults.length], content: 'new' } }] } : 'Both files are updated.',
  },
}, async ({ melo, openPage }) => {
  const chatId = await melo.openChat();
  const workspace = join(melo.home, 'workspaces', 'chats', chatId);
  await mkdir(workspace, { recursive: true });
  await Promise.all(FILES.map(name => writeFile(join(workspace, name), 'old')));
  const onDisk = () => Promise.all(FILES.map(name => readFile(join(workspace, name), 'utf8')));

  const page = await openPage();
  const composer = page.locator('#composer');
  await composer.fill('Update a.txt and b.txt to new. Do not use the network.');
  await composer.press('Enter');
  const grant = page.locator('[data-action=file-safety-allow][data-scope=task]');
  await grant.waitFor();
  assert.equal(await page.locator('[data-action=file-safety-allow][data-scope=once]').count(), 1);
  assert.equal(await page.locator('[data-action=file-safety-deny]').count(), 1);
  assert.equal(await page.locator('[data-action=file-safety-allow][data-persistent="1"]').count(), 1);
  assert.match(await grant.textContent(), /Allow.*task/i);
  assert.deepEqual(await onDisk(), ['old', 'old'], 'no write before approval');
  await grant.click();
  await page.locator('[data-action=stop-send]').waitFor({ state: 'detached', timeout: 30_000 });
  assert.deepEqual(await onDisk(), ['new', 'new']);
  assert.equal(await grant.count(), 0);
}));
