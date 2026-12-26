import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { journey } from '../../src/testSupport/e2e/journey.js';

const INSTRUCTIONS = '整理文件夹里的内容，写成一份清单。', COMMAND = 'printf ready > ready.txt';
const CREATE = { action: 'create', title: '每日清单', instructions: INSTRUCTIONS, repeat: 'daily', at: '09:00', commands: [], weekdays: null, everyMinutes: null, id: null };
const PICTURES = fileURLToPath(new URL('../../.tmp/e2e/scheduled-task-pages/', import.meta.url));

// The run needs a command that nobody has approved for the task yet.
function reply({ userText, toolResults }) {
  if (userText.startsWith('Remove ')) return toolResults.length ? '保留任务。' : {
    toolCalls: [{ name: 'scheduled_task', arguments: { ...CREATE, action: 'delete', id: userText.slice(7) } }],
  };
  if (userText !== INSTRUCTIONS) return toolResults.length ? '已经安排好了。' : { toolCalls: [{ name: 'scheduled_task', arguments: CREATE }] };
  return toolResults.length ? '清单已处理。' : { toolCalls: [{ name: 'bash', arguments: { command: COMMAND, timeout: null, cwd: null, outside_sandbox: null } }] };
}

test('the user agrees to a scheduled task on its card and manages it on its page', { timeout: 120_000 }, journey({
  entry: 'src/server.js', locale: 'zh-CN', model: { reply },
}, async ({ melo, openPage }) => {
  await mkdir(PICTURES, { recursive: true });
  const stored = async () => (await melo.get('/api/scheduled-tasks')).tasks;
  await melo.openChat();
  const page = await openPage();
  const picture = name => page.screenshot({ animations: 'disabled', path: `${PICTURES}${name}.png` });
  await page.locator('#composer').fill('每天早上九点整理一份清单');
  await page.locator('#composer').press('Enter');
  const card = page.locator('[data-schedule-request]');
  await card.getByText('每天 09:00').waitFor();
  assert.match(await card.innerText(), new RegExp(INSTRUCTIONS));
  await picture('card');
  assert.deepEqual(await stored(), []);
  await card.getByRole('button', { name: '创建', exact: true }).click();
  await card.waitFor({ state: 'detached' });
  await page.waitForFunction(() => !document.querySelector('[data-action=stop-send]'));

  const [created] = await stored();
  await page.locator('#composer').fill('Remove ' + created.id);
  await page.locator('#composer').press('Enter');
  await card.getByText('删除定时任务「每日清单」？', { exact: true }).waitFor();
  assert.match(await card.innerText(), /已安排/);
  await picture('delete-card');
  await card.getByRole('button', { name: '取消', exact: true }).click();
  await card.waitFor({ state: 'detached' });
  await page.waitForFunction(() => !document.querySelector('[data-action=stop-send]'));
  assert.equal((await stored()).length, 1);
  await page.locator('[data-action=neural-group][data-group=system]').click();
  await page.locator('.neural-branch[data-section=schedules]').click();
  const row = status => page.locator(`[data-schedule-status=${status}]`);
  await row('ready').getByText('每日清单').waitFor();
  await picture('planned');
  await page.locator('[data-task-action=run]').click();
  await row('waiting').getByText(COMMAND).waitFor({ timeout: 20_000 });
  await picture('waiting');
  await page.locator('[data-action=schedule-approve-command]').click();
  await page.getByText('已允许', { exact: true }).waitFor();
  assert.deepEqual((await stored())[0].commands, [COMMAND]);
  // A build input changes after approval, and then again while the user is
  // looking at the new version. Neither the old approval nor a stale click works.
  const input = join(melo.home, 'workspaces', 'chats', (await stored())[0].chatId, 'package.json');
  await writeFile(input, '{"version":"1.0.0"}');
  await page.setViewportSize({ width: 760, height: 900 });
  await page.reload();
  await page.getByText('重新允许', { exact: true }).waitFor();
  await page.getByText('package.json', { exact: true }).waitFor();
  await picture('changed-file');
  const approve = page.locator('[data-action=schedule-approve-command]');
  const shown = await approve.getAttribute('data-version');
  const reapprovalBox = await approve.boundingBox();
  assert.ok(reapprovalBox && reapprovalBox.x >= 0 && reapprovalBox.x + reapprovalBox.width <= 760);
  await writeFile(input, '{"version":"2.0.0"}');
  await approve.click();
  await page.waitForFunction(version => {
    const button = document.querySelector('[data-action=schedule-approve-command]');
    return button && button.dataset.version !== version;
  }, shown);
  assert.equal((await stored())[0].runs[0].waiting[0].approval.status, 'changed');
  await approve.click();
  await page.getByText('已允许', { exact: true }).waitFor();
  assert.equal((await stored())[0].runs[0].waiting[0].approval.status, 'allowed');
  await page.locator('[data-task-action=resume]').click();
  await row('ready').waitFor();
  await page.locator('[data-task-action=pause]').click();
  await row('paused').waitFor();

  await page.setViewportSize({ width: 760, height: 900 });
  const box = await page.locator('[data-action=schedule-delete]').boundingBox();
  assert.ok(box && box.x >= 0 && box.x + box.width <= 760, 'the buttons stay inside a narrow window');
  await picture('narrow');
  await page.locator('[data-action=schedule-delete]').click();
  assert.equal((await stored()).length, 1, 'the first press only asks');
  await page.locator('[data-action=schedule-delete]').click();
  await page.getByText('还没有定时任务').waitFor();
  assert.deepEqual(await stored(), []);
}));
