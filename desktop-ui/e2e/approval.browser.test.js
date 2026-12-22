import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { journey } from '../../src/testSupport/e2e/journey.js';

const FILE = 'notes.txt', DONE = '已经改好了。';
const request = content => `把 ${FILE} 改成“${content}”`;

// The model writes what the user asked for. After a refusal it tries the same
// write once more, as a real model may, and then claims success either way.
function reply({ userText, toolResults }) {
  const refusedOnce = toolResults.length === 1 && !JSON.parse(toolResults[0].output).ok;
  if (toolResults.length && !refusedOnce) return DONE;
  return { toolCalls: [{ name: 'file_write', arguments: { path: FILE, content: userText.match(/“(.+)”/)[1] } }] };
}

// The completion check goes by what the tools really did.
function check({ userText }) {
  const { goal, observations } = JSON.parse(userText);
  const written = observations.find(row => row.ok && row.executed);
  return JSON.stringify({
    evaluationValid: true, needsEvaluation: false, turnKind: 'task', nextStep: '',
    ...(written ? { decision: 'complete', reasonType: 'fulfilled', reason: '文件已写入。' }
      : { decision: 'needs_user', reasonType: 'permission', reason: '修改文件没有得到允许。' }),
    requirements: [{ text: goal, kind: 'external_effect', status: written ? 'met' : 'unavailable', evidenceIds: written ? [written.id] : [] }],
  });
}

// One chat, one file: refuse, allow once, allow always, change without a
// question, revoke in the settings, and be asked again. The file on disk is
// read at every step, because a card that closes proves nothing by itself.
for (let run = 1; run <= 5; run++) test(`${run} a refused change never reaches the file, an allowed one does, and a revoked permission asks again`, { timeout: 120_000 }, journey({
  entry: 'src/server.js', locale: 'zh-CN', model: { reply, internal: { check } },
}, async ({ melo, model, openPage }) => {
  const chatId = await melo.openChat();
  const workspace = join(melo.home, 'workspaces', 'chats', chatId), path = join(workspace, FILE);
  await mkdir(workspace, { recursive: true });
  await writeFile(path, 'first');
  const onDisk = () => readFile(path, 'utf8');

  const page = await openPage();
  const composer = page.locator('#composer'), card = page.locator('.file-safety-shell');
  const allow = scope => card.locator(`[data-action=file-safety-allow]${scope}`);
  const deny = card.locator('[data-action=file-safety-deny]');
  let asked = 0;
  const ask = async content => {
    await composer.fill(request(content));
    await composer.press('Enter');
    asked++;
  };
  // A card that nobody answers keeps the turn open, so an unexpected question fails here.
  const answer = async () => {
    await page.waitForFunction(count => document.querySelectorAll('.message.assistant:not(.is-streaming)').length >= count
      && !document.querySelector('[data-action=stop-send]'), asked, { timeout: 20_000 });
    return page.locator('.message.assistant').last().innerText();
  };
  const results = () => model.turns().at(-1).toolResults.map(result => JSON.parse(result.output));

  // Refuse. The second try of the model is refused without another question.
  await ask('second');
  await card.waitFor();
  assert.match(await card.innerText(), new RegExp(`${FILE}[\\s\\S]*first[\\s\\S]*second`), 'the card names the file and shows the old and the new text');
  assert.equal(await onDisk(), 'first', 'nothing is written while the card waits');
  await deny.click();
  const refused = await answer();
  assert.equal(await onDisk(), 'first', 'a refused change leaves the file alone');
  assert.deepEqual(results().map(result => result.code), ['PERMISSION_DENIED', 'PERMISSION_DENIED']);
  assert.match(refused, /需要你的授权/);
  assert.ok(!refused.includes(DONE), 'the reply does not claim a change that was refused');

  // Allow this one change. It neither remembers the refusal nor the permission.
  await ask('second');
  await card.waitFor();
  assert.equal(await onDisk(), 'first');
  await allow('[data-scope=once]').click();
  assert.ok((await answer()).includes(DONE));
  assert.equal(await onDisk(), 'second');

  // Allow always, then change the file again without a question.
  await ask('third');
  await card.waitFor();
  assert.equal(await onDisk(), 'second', 'allowing one change does not allow the next');
  await allow('[data-persistent="1"]').click();
  await answer();
  assert.equal(await onDisk(), 'third');
  await ask('fourth');
  await answer();
  assert.equal(await onDisk(), 'fourth');

  // Revoke it where the card says it can be revoked.
  await page.locator('[data-action=neural-group][data-group=system]').click();
  await page.locator('.neural-branch[data-section=safety]').click();
  const rule = page.locator('.safety-rule-row').filter({ hasText: path });
  await rule.waitFor();
  assert.match(await rule.innerText(), /写入 — 当前文件/);
  await rule.locator('[data-action=safety-allowlist-remove]').click();
  await rule.waitFor({ state: 'detached' });
  await page.getByText('还没有长期授权').waitFor();

  await page.locator(`.neural-branch[data-action=open-chat][data-chat-id="${chatId}"]`).click();
  await composer.waitFor();
  await ask('fifth');
  await card.waitFor();
  assert.equal(await onDisk(), 'fourth', 'a revoked permission asks before it writes');
  await deny.click();
  await answer();
  assert.equal(await onDisk(), 'fourth');
}));
