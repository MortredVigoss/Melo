import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sandboxSupport } from '../../src/safety/commandSandbox.js';
import { journey } from '../../src/testSupport/e2e/journey.js';

const REPOSITORY = fileURLToPath(new URL('../../', import.meta.url));
const support = sandboxSupport();
const onDisk = path => readFile(path, 'utf8').catch(error => error.code);

// The user names the command in corner quotes, and the model runs it once.
const reply = ({ userText, toolResults }) => toolResults.length ? '命令结束。'
  : { toolCalls: [{ name: 'bash', arguments: { command: userText.match(/「(.+?)」/)[1], timeout: null, cwd: null, outside_sandbox: null } }] };

// Temporary folders are writable in the sandbox, so the place outside the working
// folder is in the repository's own ignored folder.
test('an approved command cannot write outside the working folder until a second card allows it, and a build inside works', {
  timeout: 120_000, skip: support.kind ? false : `no sandbox on this machine (${support.reason})`,
}, async t => {
  await mkdir(join(REPOSITORY, '.tmp'), { recursive: true });
  const outside = await realpath(await mkdtemp(join(REPOSITORY, '.tmp', 'sandbox-journey-')));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const target = join(outside, 'result.txt');
  await journey({ entry: 'src/server.js', locale: 'zh-CN', model: { reply } }, async ({ melo, model, openPage }) => {
    const chatId = await melo.openChat();
    const folder = join(melo.home, 'workspaces', 'chats', chatId);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'package.json'), JSON.stringify({ name: 'journey', version: '1.0.0', scripts: { build: 'mkdir -p dist && echo built > dist/out.txt' } }));
    const page = await openPage();
    const composer = page.locator('#composer');
    const card = page.locator('.file-safety-shell'), outsideCard = card.filter({ hasText: '在沙箱外运行一次？' });
    const allow = '[data-action=file-safety-allow][data-scope=once]', deny = '[data-action=file-safety-deny]';
    let answers = 0;
    const ask = async command => { await composer.fill(`项目命令「${command}」`); await composer.press('Enter'); await card.locator(allow).click(); };
    const finished = async () => {
      answers++;
      await page.waitForFunction(count => document.querySelectorAll('.message.assistant:not(.is-streaming)').length >= count
        && !document.querySelector('[data-action=stop-send]'), answers, { timeout: 20_000 });
      return JSON.parse(model.turns().at(-1).toolResults.at(-1).output);
    };

    await ask('npm run build');
    assert.equal((await finished()).ok, true);
    assert.equal(await onDisk(join(folder, 'dist/out.txt')), 'built\n');

    const command = `echo written > ${target}`;
    await ask(command);
    await outsideCard.waitFor();
    assert.ok((await outsideCard.innerText()).includes(target), 'the card names the place');
    assert.equal(await onDisk(target), 'ENOENT', 'the approved command did not get there');
    assert.equal(await outsideCard.locator('[data-persistent="1"]').isDisabled(), true, 'there is no lasting permission');
    await outsideCard.locator(deny).click();
    assert.equal((await finished()).ok, false);
    assert.equal(await onDisk(target), 'ENOENT');

    await ask(command);
    await outsideCard.locator(allow).click();
    assert.equal((await finished()).ok, true);
    assert.equal(await onDisk(target), 'written\n');
  })(t);
});
