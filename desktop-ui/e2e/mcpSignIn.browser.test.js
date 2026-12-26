import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { journey } from '../../src/testSupport/e2e/journey.js';
import { startOAuthMcpServer } from '../../src/testSupport/oauthMcpServer.js';

const PICTURES = fileURLToPath(new URL('../../.tmp/e2e/mcp-sign-in/', import.meta.url));

// Adding a remote service, signing in to it in the browser, and leaving again, the way a user does it.
test('a service with a sign-in is added, signed in to in the browser and signed out of, all from the settings', { timeout: 120_000 }, t => journey({
  entry: 'src/server.js', locale: 'zh-CN', model: { reply: () => 'ok' }, env: { MELO_KEYCHAIN: '0' },
}, async ({ melo, openPage }) => {
  await mkdir(PICTURES, { recursive: true });
  const service = await startOAuthMcpServer(t);
  await melo.post('/api/settings', { activeView: 'customize', selectedCustomizeSection: 'advanced' });
  const page = await openPage({ viewport: { width: 1100, height: 1000 } });
  const form = page.locator('[data-mcp-setup]');
  await page.locator('.page-customize').waitFor();
  // The lists of the page are folded: open what is around the form.
  await page.evaluate(() => { for (let at = document.querySelector('[data-mcp-setup]'); at; at = at.parentElement) if (at.tagName === 'DETAILS') at.open = true; });
  await form.locator('[name=name]').fill('notes');
  await form.locator('[name=url]').fill(service.url);
  await form.locator('[data-action=manage-add-http-mcp]').click();

  const row = page.locator('.list-row', { has: page.locator('[data-mcp-sign-in]') });
  const open = async () => { await row.waitFor({ state: 'attached' }); await page.evaluate(() => { for (let at = document.querySelector('[data-mcp-sign-in]'); at; at = at.parentElement) if (at.tagName === 'DETAILS') at.open = true; }); };
  await open();
  await row.getByText('需要登录').waitFor();
  await page.locator('.notice,[role=status],[role=alert]').getByText('需要登录').first().waitFor();
  await row.locator('[data-mcp-app] summary').click();
  await row.screenshot({ path: `${PICTURES}needed.png` });

  const popup = page.waitForEvent('popup');
  await row.locator('[data-sign-in-action=start]').click();
  const signInPage = await popup;
  await signInPage.getByText('登录完成').waitFor();
  await signInPage.close();
  await open();
  await row.locator('[data-sign-in-action=sign-out]').waitFor();
  assert.equal(await row.locator('[data-mcp-status]').textContent(), '已连接');
  assert.match(await row.textContent(), /mcp__notes__note/);
  await row.screenshot({ path: `${PICTURES}signed-in.png` });

  const { servers } = JSON.parse(await readFile(join(melo.home, 'mcp-sign-ins.json'), 'utf8')), { tokens } = servers.notes.plain;
  assert.equal((await page.content()).includes(tokens.access_token), false);
  assert.equal(JSON.stringify(await melo.get('/api/bootstrap')).includes(tokens.refresh_token), false);

  await row.locator('[data-sign-in-action=sign-out]').click();
  await row.locator('[data-sign-in-action=start]').waitFor();
  assert.deepEqual(service.state.revoked, [tokens.refresh_token]);
})(t));
