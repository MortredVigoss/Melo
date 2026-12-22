import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { journey } from '../src/testSupport/e2e/journey.js';
import { putWorkspace } from './workspaceProtocol.js';

const TOKEN = 'fixture-sync-token-'.repeat(3);
// The memory runtime is on, as in the product, but without its embedding model:
// sync needs no vectors, and a server that stops while the model is computing
// one aborts instead of exiting, which the journey reports.
const env = { MELO_SYNC_TOKEN: TOKEN, MELO_LOCAL_API_AUTH: 'required', MELO_MEMORY_RUNTIME: '1', MELO_EMBED_MODEL_DIR: '/nonexistent/melo-model' };
const options = { entry: 'src/server.js', connected: false, env };

// A client of the desktop's sync endpoint: the desktop's own token, which the relay adds, and the sync password.
const syncClient = melo => async (body, { path = '/api/mobile-sync', headers = {}, status = 200 } = {}) => {
  const response = await fetch(melo.base + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-melo-token': melo.token, authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  assert.equal(response.status, status, await response.clone().text());
  return response.json();
};
const record = (snapshot, kind, id) => snapshot.workspace.records.find(row => row.kind === kind && row.id === id);

test('sync requires authentication, survives restarts and never revives a deleted chat', { timeout: 50_000 }, journey({
  ...options,
  state: { chats: [{ id: 'desktop-test', title: 'Desktop', messages: [{ id: 'reminder:legacy', role: 'assistant', content: 'Reminder received', createdAt: '2026-10-06T12:00:00.000Z' }] }] },
}, async ({ melo }) => {
  const sync = syncClient(melo);
  assert.match((await sync(null, { headers: { authorization: '' }, status: 401 })).error, /^Mobile sync/);
  assert.equal((await sync(null, { headers: { 'x-melo-token': '' }, status: 401 })).error, 'UNAUTHORIZED');

  const stamp = '2026-10-06T12:00:00.000Z';
  const phone = { version: 1, chats: [{ id: 'phone-test', title: 'Phone', createdAt: stamp, updatedAt: stamp, messages: [{ id: 'phone-message', role: 'user', content: 'Hello from phone', createdAt: stamp }] }] };
  assert.equal((await sync(phone)).chats.find(chat => chat.id === 'phone-test').messages.length, 1);
  await sync(phone, { headers: { origin: 'https://attacker.invalid' }, status: 403 });

  await melo.restart();
  const after = await sync();
  assert.equal(after.chats.find(chat => chat.id === 'phone-test').messages[0].content, 'Hello from phone');
  assert.equal(after.chats.find(chat => chat.id === 'desktop-test').messages[0].id, 'reminder:legacy');
  assert.ok(after.workspace.records.some(row => row.id === 'reminder:legacy'));

  await melo.post('/api/chats/delete', { chatId: 'phone-test' });
  await melo.restart();
  const stale = await sync(phone);
  assert.ok(!stale.chats.some(chat => chat.id === 'phone-test'));
  assert.ok(stale.deletedChats.some(row => row.id === 'phone-test'));
  assert.equal((await sync({ version: 1, chats: [], deletedChats: [{ id: 'desktop-test', deletedAt: stamp }] })).chats.length, 0);

  await sync({ version: 1, chats: [], padding: 'x'.repeat(8 * 1024 * 1024) }, { status: 413 });
  const unchanged = await sync();
  assert.equal(unchanged.chats.length, 0);
  assert.equal(unchanged.deletedChats.length, 2);
}));

test('context sync persists across restart, retains conflicts, and replays sources without rerunning tasks', { timeout: 50_000 }, journey(options, async ({ melo }) => {
  const sync = syncClient(melo);
  assert.equal((await sync()).workspace.version, 1);

  const date = '2026-10-09T01:00:00.000Z';
  const incoming = { version: 1, chats: [{ id: 'phone-chat', title: 'phone', createdAt: date, updatedAt: date, messages: [{ id: 'phone-message', role: 'assistant', content: 'reference', createdAt: date }] }], workspace: { version: 1, records: [] } };
  const put = (kind, id, value) => putWorkspace(incoming.workspace, kind, id, value, 'phone');
  put('agent', 'phone-role', { name: 'Phone role', instructions: 'Be concise', identity: '', soul: '' });
  put('conversation', 'phone-chat', { agentId: 'phone-role', knowledgeIds: ['note'] });
  put('knowledge', 'note', { title: 'Note', content: 'mobile context' });
  const memoryID = 'promoted:http-fixture', memoryKey = 'memory_' + createHash('sha256').update(memoryID).digest('hex');
  put('memory', memoryKey, { id: memoryKey, memoryID, text: 'User prefers tea', originalFact: 'User prefers tea', scope: 'chat', status: 'active', chatId: 'phone-chat', messageId: '', projectId: '', agentId: 'phone-role', sourceText: 'I prefer tea', category: 'user_preference', updatedAt: date, userEdited: false });
  put('message', 'phone-message', { chatId: 'phone-chat', models: [{ requestedModel: 'chosen', reportedModel: 'actual' }], scene: { runId: 'remote-run', status: 'completed', sources: [{ url: 'https://example.org/ref', title: 'Used source', appeared: true, cited: true, accessed: true, reading: 'partial' }] } });
  await sync(incoming);
  const [scene] = (await melo.get('/api/chat/scenes?chatId=phone-chat')).scenes;
  assert.equal(scene.sources[0].cited, true);
  assert.equal(scene.status, 'completed');

  await melo.restart();
  const after = await sync();
  const role = record(after, 'agent', 'phone-role').versions[0].value;
  assert.equal(role.identity, '');
  assert.equal(role.instructions, 'Be concise');
  const memory = record(after, 'memory', memoryKey).versions[0].value;
  assert.equal(memory.text, 'User prefers tea');
  const paused = structuredClone(after);
  putWorkspace(paused.workspace, 'memory', memoryKey, { ...memory, status: 'forgotten', userEdited: true, updatedAt: '2026-10-09T02:00:00.000Z' }, 'phone');
  await sync(paused);

  await melo.restart();
  assert.equal(record(await sync(), 'memory', memoryKey).versions[0].value.status, 'forgotten', 'a forgotten memory stays forgotten after a restart');
  const changed = structuredClone(record(after, 'knowledge', 'note'));
  changed.versions = [{ clock: { other: 1 }, value: { ...changed.versions[0].value, content: 'other edit' } }];
  const { versions } = record(await sync({ version: 1, chats: [], workspace: { version: 1, records: [changed] } }), 'knowledge', 'note');
  assert.equal(versions.length, 2);
  const choice = { kind: 'knowledge', id: 'note', index: 0, expected: versions[0] };
  await sync(choice, { path: '/api/mobile-sync/resolve' });
  await sync(choice, { path: '/api/mobile-sync/resolve', status: 409 });

  // A client that predates workspace context neither loses nor clears it.
  const legacy = await sync({ version: 1, chats: [] });
  assert.ok(record(legacy, 'agent', 'phone-role'));
  assert.equal(legacy.chats.find(chat => chat.id === 'phone-chat').messages.length, 1);
  assert.equal(record(legacy, 'message', 'phone-message').versions[0].value.models[0].reportedModel, 'actual');
  const saved = JSON.parse(await readFile(join(melo.home, 'desktop/state.json'), 'utf8'));
  assert.equal(saved.chats.find(chat => chat.id === 'phone-chat').agentId, 'phone-role');
}));
