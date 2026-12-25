import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { journey } from '../../src/testSupport/e2e/journey.js';

const INSTRUCTIONS = '整理文件夹里的内容，写成一份清单。', COMMAND = 'printf ready > ready.txt';
const CREATE = { action: 'create', title: '每日清单', instructions: INSTRUCTIONS, repeat: 'daily', at: '09:00', commands: [], weekdays: null, everyMinutes: null, id: null };
const PICTURES = fileURLToPath(new URL('../../.tmp/e2e/scheduled-task-pages/', import.meta.url));

// The run needs a command that nobody has approved for the task yet.
function reply({ userText, toolResults }) {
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
  const picture = name => page.screenshot({ path: `${PICTURES}${name}.png` });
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
