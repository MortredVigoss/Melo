import test from 'node:test';
import assert from 'node:assert/strict';
import { putWorkspace, stableJSON } from '../mobile-sync/workspaceProtocol.js';
import { journey } from '../src/testSupport/e2e/journey.js';

const token = 'fixture-settings-secret-'.repeat(3);

// Every Agent now starts with the full base set (2026-10-22), so the widening
// under test is delegation, which a member Agent still starts without.
for (let run = 1; run <= 3; run++) test(`${run} sync token cannot approve capability grants; only explicit desktop approval survives cold restart`, { timeout: 60_000 }, journey({
  entry: 'src/server.js', locale: 'zh-CN', connected: false, env: { MELO_SYNC_TOKEN: token },
}, async ({ melo, openPage }) => {
  const request = (path, body, { auth = false, origin } = {}) => fetch(melo.base + path, {
    method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
    headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${token}` } : {}), ...(origin ? { origin } : {}) },
  });
  const profile = async () => (await melo.bootstrap()).customize.agents.find(agent => agent.id === 'research');
  const showAgent = () => melo.post('/api/settings', { activeView: 'agent', selectedAgentId: 'research' });

  // The phone asks for one wider and one narrower permission. The narrower one applies at once.
  assert.equal((await profile()).capabilities.delegate, false);
  await showAgent();
  const workspace = await (await request('/api/agent-settings-sync', null, { auth: true })).json();
  const row = workspace.records.find(record => JSON.parse(record.versions[0].value.content).agentId === 'research');
  const value = JSON.parse(row.versions[0].value.content);
  Object.assign(value.capabilities, { delegate: true, readFiles: false, mcpServers: ['unapproved-server'] });
  putWorkspace(workspace, 'knowledge', row.id, { ...row.versions[0].value, content: stableJSON(value) }, 'phone');
  assert.equal((await request('/api/agent-settings-sync', workspace, { auth: true })).status, 200);
  let updated = await profile();
  assert.equal(updated.capabilities.delegate, false);
  assert.equal(updated.capabilities.readFiles, false);
  assert.deepEqual(updated.capabilities.mcpServers, []);
  assert.ok(updated.pendingCapabilityChange);

  // Neither the phone's token nor a request without the desktop's origin can confirm it, nor can a stale one.
  const body = { id: updated.pendingCapabilityChange.id, expected: updated.pendingCapabilityChange.fingerprint, accept: true };
  assert.equal((await request('/api/agent-settings-sync/confirm', body, { auth: true, origin: melo.base })).status, 403);
  assert.equal((await request('/api/agent-settings-sync/confirm', body)).status, 403);
  assert.equal((await request('/api/agent-settings-sync/confirm', { ...body, expected: 'stale' }, { origin: melo.base })).status, 409);
  await melo.restart();
  updated = await profile();
  assert.equal(updated.capabilities.delegate, false);
  assert.ok(updated.pendingCapabilityChange);

  await showAgent();
  const page = await openPage();
  await page.getByText('同步权限变更待桌面确认', { exact: true }).first().waitFor();
  const confirm = page.locator('[data-action="confirm-agent-settings"][data-accept="true"]').first();
  assert.equal(await confirm.isEnabled(), true);
  const form = page.locator('form[data-form=agent-profile-update]').first();
  await form.locator('[data-action=form-settings-edit]').click();
  assert.equal(await confirm.isEnabled(), false, 'Do not apply a remote proposal over an editing draft');
  await form.locator('[data-action=form-settings-cancel]').click();
  assert.equal(await confirm.isEnabled(), true);
  await confirm.click();
  await page.waitForFunction(() => !document.querySelector('[data-action="confirm-agent-settings"]'));
  updated = await profile();
  assert.equal(updated.capabilities.delegate, true);
  assert.deepEqual(updated.capabilities.mcpServers, ['unapproved-server']);
  assert.equal(updated.pendingCapabilityChange, null);
  await page.close();
  await melo.restart();
  assert.equal((await profile()).capabilities.delegate, true);
}));
