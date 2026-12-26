import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { journey } from '../../src/testSupport/e2e/journey.js';

const PICTURES = fileURLToPath(new URL('../../.tmp/e2e/mcp-agents/', import.meta.url));

async function notesService(t) {
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    if (request.method !== 'POST') return response.writeHead(405).end();
    const message = JSON.parse(raw);
    const result = { initialize: { protocolVersion: '2025-11-25', serverInfo: { name: 'notes', version: '1' }, capabilities: { tools: {} } },
      'tools/list': { tools: [{ name: 'note', description: 'Save a note.', inputSchema: { type: 'object' } }] } }[message.method];
    if (!result) return response.writeHead(message.id === undefined ? 202 : 400).end();
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}/mcp`;
}

// "Connected" used to say nothing about who may use a service: the Agents that were there already could not.
test('a new service is given to the Agents the user ticks, and the page says who may use it and why it is not connected', { timeout: 120_000 }, t => journey({
  entry: 'src/server.js', locale: 'zh-CN', model: { reply: () => 'ok' },
}, async ({ melo, model, openPage }) => {
  await mkdir(PICTURES, { recursive: true });
  const url = await notesService(t);
  await melo.post('/api/agents/create-custom', {});
  await melo.post('/api/settings', { activeView: 'customize', selectedCustomizeSection: 'advanced' });
  const page = await openPage({ viewport: { width: 1100, height: 1000 } });
  const form = page.locator('[data-mcp-setup]');
  await page.locator('.page-customize').waitFor();
  // Waits for the element it is given. Built-in services have the same blocks, and stand first until the states are read.
  const unfold = target => target.evaluate(node => { for (let at = node; at; at = at.parentElement) if (at.tagName === 'DETAILS') at.open = true; });
  const add = async (name, address) => {
    await unfold(form);
    await form.locator('[name=name]').fill(name);
    await form.locator('[name=url]').fill(address);
  };
  const row = name => page.locator('.list-row').filter({ has: page.locator(`[data-server-name="${name}"]`) }).last();
  // Whether the main Agent is told of the tool in a conversation of its own.
  const known = async () => {
    const before = model.turns().length, { activeChat } = await melo.post('/api/chats', { projectId: null, mode: 'chat' });
    await melo.post('/api/chat/send', { chatId: activeChat.id, mode: 'chat', content: 'Hello there' });
    await melo.post('/api/settings', { activeView: 'customize', selectedCustomizeSection: 'advanced' });
    await page.reload();
    await page.locator('.page-customize').waitFor();
    return model.turns().slice(before).map(turn => JSON.stringify(turn.body).includes('mcp__notes__note'));
  };

  // Everybody is ticked, as a new Agent would get it; one is left out.
  await add('notes', url);
  const boxes = form.locator('[name=agentIds]'), names = await form.locator('.mcp-agent').allInnerTexts();
  assert.deepEqual(names.map(name => name.trim()), ['主 Agent', '自定义 Agent 1'], 'the Agents the user knows, and no others');
  assert.equal(await boxes.evaluateAll(all => all.every(box => box.checked)), true);
  await boxes.last().uncheck();
  await form.screenshot({ path: `${PICTURES}add.png` });
  await form.locator('[data-action=manage-add-http-mcp]').click();
  await row('notes').locator('[data-mcp-agents]').waitFor({ state: 'attached' });
  await unfold(row('notes').locator('[data-mcp-agents]'));
  await row('notes').getByText('已连接').waitFor();
  const who = await row('notes').locator('[data-mcp-agents] > .list-row-meta').innerText();
  assert.ok(who.includes(names[0].trim()), who);
  assert.equal(who.includes(names.at(-1).trim()), false, who);
  assert.deepEqual(await known(), [true], 'the main Agent is offered the tool in its next conversation');

  // The same block changes it later, and how long one call may take.
  const settings = row('notes').locator('[data-mcp-settings]');
  await unfold(settings);
  for (const box of await settings.locator('[name=agentIds]').all()) await box.uncheck();
  await settings.locator('[name=timeoutSeconds]').selectOption('900');
  await row('notes').screenshot({ path: `${PICTURES}row.png` });
  await settings.locator('[data-action=manage-save-mcp-settings]').click();
  await row('notes').locator('[data-mcp-agents="0"]').getByText('还没有 Agent 可以用它').waitFor({ state: 'attached' });
  assert.equal(JSON.parse(await readFile(join(melo.home, 'config.json'), 'utf8')).mcpServers.notes.timeoutSeconds, 900);
  assert.deepEqual(await known(), [false]);

  // A service that is not there says so, in the notice and in its row.
  await add('absent', `http://127.0.0.1:${await freePort()}/mcp`);
  await form.locator('[data-action=manage-add-http-mcp]').click();
  await page.locator('.notice,[role=status],[role=alert]').getByText('那个地址上没有程序在运行').first().waitFor();
  await row('absent').locator('[data-mcp-problem=not-running]').waitFor({ state: 'attached' });
  await unfold(row('absent').locator('[data-mcp-problem]'));
  await row('absent').screenshot({ path: `${PICTURES}problem.png` });
})(t));

async function freePort() {
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const { port } = server.address(); await new Promise(done => server.close(done));
  return port;
}
