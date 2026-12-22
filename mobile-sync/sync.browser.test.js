import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { journey } from '../src/testSupport/e2e/journey.js';
import { mergeSnapshots, requireDeletionAcknowledgement } from './protocol.js';
import { createSyncServer } from './server.js';
import { putWorkspace } from './workspaceProtocol.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const TOKEN = 'fixture-sync-token-'.repeat(3);
const AUTHORIZATION = { authorization: `Bearer ${TOKEN}` };
const PROJECT = 'phone-project', CHAT = 'phone-chat';

async function startSyncService() {
  const directory = await mkdtemp(join(tmpdir(), 'melo-sync-service-'));
  const server = createSyncServer({ token: TOKEN, directory });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  server.unref();
  return {
    url: `http://127.0.0.1:${server.address().port}/v1/sync`,
    async close() {
      server.closeAllConnections();
      await new Promise(done => server.close(done));
      await rm(directory, { recursive: true, force: true });
    },
  };
}

// Follows the phones' sync steps with the JavaScript protocol: post the whole
// copy, check that deletions were acknowledged, merge the answer. The Swift and
// Kotlin implementations have their own tests.
function createPhone(service, device = 'phone', snapshot = { version: 1, chats: [], workspace: { version: 1, records: [] } }) {
  return {
    snapshot: () => snapshot,
    say(id, title, content, minute) {
      const at = new Date(Date.UTC(2026, 9, 1, 9, minute)).toISOString();
      const chat = snapshot.chats.find(row => row.id === id) || { id, title, createdAt: at, messages: [] };
      const messages = [...chat.messages, { id: `${device}-message-${minute}`, role: 'user', content, createdAt: at }];
      snapshot = { ...snapshot, chats: [...snapshot.chats.filter(row => row !== chat), { ...chat, updatedAt: at, messages }] };
    },
    edit(kind, id, value) { putWorkspace(snapshot.workspace, kind, id, value, device); },
    versions: (kind, id) => snapshot.workspace.records.find(row => row.kind === kind && row.id === id)?.versions.map(version => version.value) || [],
    async sync() {
      const response = await fetch(service.url, { method: 'POST', headers: { ...AUTHORIZATION, 'content-type': 'application/json' }, body: JSON.stringify(snapshot) });
      assert.equal(response.status, 200, await response.clone().text());
      const remote = await response.json();
      requireDeletionAcknowledgement(snapshot, remote);
      snapshot = mergeSnapshots(snapshot, remote);
    },
    /** Another device with the same data, as of now. */
    copy: name => createPhone(service, name, structuredClone(snapshot)),
  };
}

// One round of the real relay process. It finds the desktop's token by itself.
async function relay(melo, service) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:MELO_|NODE_OPTIONS$)/.test(name)));
  const { stdout, stderr } = await promisify(execFile)(process.execPath, ['mobile-sync/desktop-relay.js', '--once'], {
    cwd: ROOT, timeout: 30_000,
    env: { ...env, MELO_HOME: melo.home, MELO_DESKTOP_PORT: new URL(melo.base).port, MELO_SYNC_URL: service.url, MELO_SYNC_TOKEN: TOKEN },
  });
  assert.deepEqual({ stdout: stdout.trim(), stderr }, { stdout: 'Chat and context sync complete', stderr: '' });
}

// The runner kills a test file after 120 s; stopping earlier leaves time for the cleanup and the evidence.
test('a phone and the desktop share a chat, settle a conflict in the interface and keep a deletion', { timeout: 75_000 }, journey({
  entry: 'src/server.js', locale: 'zh-CN', env: { MELO_SYNC_TOKEN: TOKEN, MELO_LOCAL_API_AUTH: 'required' },
}, async ({ melo, openPage }) => {
  const service = await startSyncService();
  try {
    const phone = createPhone(service);
    const page = await openPage();
    const sidebar = page.locator('.reading-sidebar');
    const open = async (group, row) => {
      const heading = sidebar.locator(`[data-action=neural-group][data-group=${group}]`);
      if (await heading.getAttribute('aria-expanded') !== 'true') await heading.click();
      await sidebar.locator(row).click();
    };
    const openChats = () => open('chat', '[data-action=open-view][data-view=chats]');
    const openProject = () => open('projects', `[data-action=focus-project][data-project-id=${PROJECT}]`);
    const chatRow = page.locator(`.chat-row[data-chat-id=${CHAT}]`);
    const instructions = page.locator('form[data-form=project-update] [name=instructions]');
    const conflicts = page.locator('.sync-conflicts');
    await sidebar.waitFor();

    // The sync password alone does not open the desktop; the relay adds the desktop's own token.
    assert.equal((await fetch(`${melo.base}/api/mobile-sync`, { headers: AUTHORIZATION })).status, 401);

    // A message from the phone shows in a window that was already open, once its chat list is opened.
    const project = { name: '搬家', goal: '月底前搬完', instructions: '先列清单' };
    phone.say(CHAT, '搬家清单', '帮我记住要先打包厨房', 1);
    phone.edit('project', PROJECT, project);
    phone.edit('conversation', CHAT, { agentId: 'main', projectId: PROJECT });
    await phone.sync();
    await relay(melo, service);
    await openChats();
    await chatRow.click();
    await page.locator('.message.user').filter({ hasText: '帮我记住要先打包厨房' }).waitFor();

    // Both change the same project before the next sync.
    await openProject();
    const form = page.locator('form[data-form=project-update]');
    await form.waitFor();
    // The page renders once more when the project memory arrives, which could swallow a click.
    await page.getByText('正在读取记忆本…').waitFor({ state: 'detached' });
    await form.locator('[data-action=form-settings-edit]').click();
    await instructions.fill('电脑上改的要求');
    await form.locator('[data-action=form-settings-save]').click();
    await form.locator('[data-edit-status=saved]').waitFor();
    phone.edit('project', PROJECT, { ...project, instructions: '手机上改的要求' });
    await phone.sync();
    await relay(melo, service);

    // Nothing is overwritten: the interface shows both versions, and the phone gets both.
    await openProject();
    await conflicts.locator('summary').first().click();
    await conflicts.locator('details').locator('summary').click();
    const version = text => conflicts.locator('section').filter({ hasText: text });
    await version('电脑上改的要求').waitFor();
    await version('手机上改的要求').waitFor();
    assert.equal(await instructions.inputValue(), '电脑上改的要求', 'the desktop keeps its own version until someone chooses');
    await phone.sync();
    assert.deepEqual(phone.versions('project', PROJECT).map(value => value.instructions).sort(), ['手机上改的要求', '电脑上改的要求'].sort());

    // The choice made in the interface becomes the only version everywhere.
    await version('手机上改的要求').locator('[data-action=resolve-sync-conflict]').click();
    await conflicts.waitFor({ state: 'detached' });
    await page.waitForFunction(text => document.querySelector('form[data-form=project-update] [name=instructions]')?.value === text, '手机上改的要求');
    await relay(melo, service);
    await phone.sync();
    assert.deepEqual(phone.versions('project', PROJECT).map(value => value.instructions), ['手机上改的要求']);

    // A second device still has the chat, and writes in it, when the desktop deletes it.
    const offline = phone.copy('tablet');
    offline.say(CHAT, '搬家清单', '离线时又写了一句', 2);
    await openChats();
    await chatRow.click();
    await page.locator('.chat-more > summary').click();
    await page.locator('[data-action=delete-active-chat]').click();
    await page.locator('.chat-file-dialog .is-danger').first().click();
    await page.waitForFunction(id => !document.querySelector(`[data-chat-id="${id}"]`), CHAT);
    await relay(melo, service);
    await offline.sync();
    assert.deepEqual(offline.snapshot().chats, [], 'the offline device learns about the deletion');
    await relay(melo, service);
    await openChats();
    await page.locator('.chat-list').waitFor();
    assert.equal(await chatRow.count(), 0, 'the late copy does not bring the chat back');

    // Nor does it return after a restart.
    await page.close();
    await melo.restart();
    await relay(melo, service);
    assert.deepEqual((await melo.bootstrap()).chats, []);
    assert.deepEqual((await melo.bootstrap()).syncConflicts, []);
  } finally { await service.close(); }
}));
