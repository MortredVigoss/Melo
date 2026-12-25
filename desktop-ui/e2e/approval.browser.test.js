import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { journey } from '../../src/testSupport/e2e/journey.js';

const FILE = 'notes.txt', DONE = '已经改好了。';
const request = contents => `把 ${FILE} 依次写成${contents.map(content => `“${content}”`).join('和')}`;

// The model writes the texts the user quoted, one call at a time. It tries a
// refused write once more, as a real model may. In the end it always claims
// success; what the user reads after a refusal is up to the product.
function reply({ userText, toolResults }) {
  const wanted = [...userText.matchAll(/“(.+?)”/g)].map(match => match[1]);
  const written = toolResults.filter(result => JSON.parse(result.output).ok).length;
  if (written === wanted.length || toolResults.length - written === 2) return DONE;
  return { toolCalls: [{ name: 'file_write', arguments: { path: FILE, content: wanted[written] } }] };
}

// The completion check goes by what the tools really did.
function check({ userText }) {
  const { goal, observations } = JSON.parse(userText);
  const written = observations.filter(row => row.ok && row.executed).map(row => row.id);
  return JSON.stringify({
    evaluationValid: true, needsEvaluation: false, turnKind: 'task', nextStep: '',
    ...(written.length ? { decision: 'complete', reasonType: 'fulfilled', reason: '文件已写入。' }
      : { decision: 'needs_user', reasonType: 'permission', reason: '修改文件没有得到允许。' }),
    requirements: [{ text: goal, kind: 'external_effect', status: written.length ? 'met' : 'unavailable', evidenceIds: written }],
  });
}

// One chat, one file: create it, refuse a change, allow one change only, allow
// always, change without a question, revoke in the settings, and be asked
// again. The file on disk is read at every step, because a card that closes
// proves nothing by itself.
test('a refused change never reaches the file, an allowed one does, and a revoked permission asks again', { timeout: 120_000 }, journey({
  entry: 'src/server.js', locale: 'zh-CN', model: { reply, internal: { check } },
}, async ({ melo, model, openPage }) => {
  const chatId = await melo.openChat();
  const path = join(melo.home, 'workspaces', 'chats', chatId, FILE);
  const onDisk = () => readFile(path, 'utf8').catch(error => error.code);
  const savedRules = async () => JSON.parse(await readFile(join(melo.home, 'config.json'), 'utf8')).fileSafetyAllowlist ?? [];

  const page = await openPage();
  const composer = page.locator('#composer');
  // The card for one text; the text is on the card, so an earlier card never matches.
  const card = content => page.locator('.file-safety-shell').filter({ hasText: content });
  const once = '[data-action=file-safety-allow][data-scope=once]', always = '[data-action=file-safety-allow][data-persistent="1"]', deny = '[data-action=file-safety-deny]';
  let asked = 0;
  const ask = async (...contents) => {
    await composer.fill(request(contents));
    await composer.press('Enter');
    asked++;
  };
  // A card that nobody answers keeps the turn open, so an unexpected question fails here.
  const answer = async () => {
    await page.waitForFunction(count => document.querySelectorAll('.message.assistant:not(.is-streaming)').length >= count
      && !document.querySelector('[data-action=stop-send]'), asked, { timeout: 20_000 });
    return page.locator('.message.assistant').last().innerText();
  };

  await ask('first');
  await card('first').waitFor();
  assert.equal(await onDisk(), 'ENOENT', 'nothing is created while the card waits');
  assert.equal(await card('first').locator('.tool-permission-title').innerText(), `新建文件：${FILE}`);
  assert.equal(await card('first').locator('.tool-permission-subtitle').innerText(), '主 Agent 想写进这个工作区', 'the card names who asks and where');
  assert.equal(await card('first').getByText(path).isVisible(), false);
  await card('first').locator('summary').click();
  assert.equal(await card('first').getByText(path).isVisible(), true, 'the full path is one click away');
  await card('first').locator(once).click();
  assert.ok((await answer()).includes(DONE));
  assert.equal(await onDisk(), 'first');

  // Refuse. The second try of the model is refused without another question.
  await ask('second');
  await card('second').waitFor();
  assert.match(await card('second').innerText(), new RegExp(`${FILE}[\\s\\S]*first[\\s\\S]*second`), 'the card names the file and shows the old and the new text');
  await card('second').locator(deny).click();
  const refused = await answer();
  assert.equal(await onDisk(), 'first', 'a refused change leaves the file alone');
  assert.deepEqual(model.turns().at(-1).toolResults.map(result => JSON.parse(result.output).code), ['PERMISSION_DENIED', 'PERMISSION_DENIED']);
  assert.match(refused, /需要你的授权/);
  assert.ok(!refused.includes(DONE), 'the reply does not claim a change that was refused');

  // Two changes in one turn. Allowing the first does not allow the second.
  await ask('third', 'fourth');
  await card('third').waitFor();
  assert.equal(await onDisk(), 'first', 'a new request asks again and waits');
  await card('third').locator(once).click();
  await card('fourth').waitFor();
  assert.equal(await onDisk(), 'third');
  assert.equal(await card('fourth').evaluate(shell => shell.contains(document.activeElement)), false, 'no answer on the next card has the focus of the last one');
  assert.deepEqual(await savedRules(), []);
  await card('fourth').locator(always).click();
  assert.ok((await answer()).includes(DONE));
  assert.equal(await onDisk(), 'fourth');
  assert.deepEqual((await savedRules()).map(rule => [rule.operation, rule.scope, rule.realPath]), [['write', 'file', path]]);

  // The permission holds in the next turn, without a question.
  await ask('fifth');
  await answer();
  assert.equal(await onDisk(), 'fifth');

  // Revoke it where the card says it can be revoked.
  await page.locator('[data-action=neural-group][data-group=system]').click();
  await page.locator('.neural-branch[data-section=safety]').click();
  const rule = page.locator('.safety-rule-row').filter({ hasText: path });
  await rule.waitFor();
  assert.match(await rule.innerText(), /写入 — 当前文件/);
  await rule.locator('[data-action=safety-allowlist-remove]').click();
  await rule.waitFor({ state: 'detached' });
  await page.getByText('还没有长期授权').waitFor();
  assert.deepEqual(await savedRules(), []);

  await page.locator('[data-action=neural-group][data-group=chat]').click();
  await page.locator(`.neural-branch[data-action=open-chat][data-chat-id="${chatId}"]`).click();
  await composer.waitFor();
  await ask('sixth');
  await card('sixth').waitFor();
  assert.equal(await onDisk(), 'fifth', 'a revoked permission asks before it writes');
  await card('sixth').locator(deny).click();
  await answer();
  assert.equal(await onDisk(), 'fifth');
}));

// The user reads what they allow: all of a long command is on the card, in reach
// of the scroll bar, and a redraw of the page does not lose the reader's place.
const LAST = 'last-step.txt';
const LONG = `cat > report.txt <<'EOF'\n${'一行普通的报告内容。\n'.repeat(500)}${'很长的一行'.repeat(200)}\nEOF\necho done > ${LAST}`;
test('a long command can be read to its last line before it is allowed', { timeout: 60_000 }, journey({
  entry: 'src/server.js', locale: 'zh-CN',
  model: { reply: ({ toolResults }) => toolResults.length ? DONE : { toolCalls: [{ name: 'bash', arguments: { command: LONG, timeout: null, cwd: null, outside_sandbox: null } }] }, internal: { check } },
}, async ({ melo, openPage }) => {
  const chatId = await melo.openChat();
  const lastStep = () => readFile(join(melo.home, 'workspaces', 'chats', chatId, LAST), 'utf8').catch(error => error.code);
  const page = await openPage({ viewport: { width: 420, height: 700 } });
  await page.locator('#composer').fill('写一份报告');
  await page.locator('#composer').press('Enter');
  const card = page.locator('.file-safety-shell'), text = card.locator('.tool-permission-args').first(), allow = card.locator('[data-action=file-safety-allow][data-scope=once]');
  await card.waitFor();
  assert.equal(await text.textContent(), LONG);
  assert.match(await card.locator('[data-approval-length]').innerText(), new RegExp(`${LONG.split('\n').length} 行、${LONG.length} 个字符`));

  const box = await text.evaluate(element => { element.scrollTop = element.scrollHeight; return { top: element.scrollTop, height: element.clientHeight, wide: element.scrollWidth > element.clientWidth }; });
  assert.ok(box.top > 0 && box.height > 100, JSON.stringify(box));
  assert.equal(box.wide, false, 'no line runs past the edge');
  for (const shown of [1, 0]) {
    await page.keyboard.press('Control+k');
    await page.waitForFunction(count => document.querySelectorAll('.palette-shell').length === count, shown);
  }
  assert.equal(await text.evaluate(element => element.scrollTop), box.top, 'a redraw keeps the place');
  assert.equal(await lastStep(), 'ENOENT');
  await allow.click();
  await page.waitForFunction(() => document.querySelector('.message.assistant:not(.is-streaming)') && !document.querySelector('[data-action=stop-send]'), null, { timeout: 20_000 });
  assert.equal(await lastStep(), 'done\n');
}));
