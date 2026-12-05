import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import { McpStdioClient } from './client.js';

test('modern HTTP registers a subscription and refreshes the tool catalog once', async t => {
  let name = 'before', lists = 0, changes = 0;
  const handler = createMcpHandler(() => {
    const server = new Server({name:'catalog',version:'1.0'}, {capabilities:{tools:{listChanged:true}}});
    server.setRequestHandler('tools/list', () => {
      lists++;
      return {tools:[{name,inputSchema:{type:'object'}}]};
    });
    return server;
  }, {legacy:'reject'});
  t.mock.method(globalThis, 'fetch', (url, init) => handler.fetch(new Request(url, init)));
  const client = new McpStdioClient({ url: 'http://localhost/mcp', onToolsChanged: () => { changes++; } });
  t.after(async () => { try { await client.disconnect(); } finally { await handler.close(); } });
  await client.connect();
  assert.equal(client.client.getProtocolEra(), 'modern');
  assert.deepEqual((await client.listTools()).map(tool => tool.name), ['before']);
  name = 'after';
  handler.notify.toolsChanged();
  for (let i = 0; i < 100 && !changes; i++) await delay(10);
  assert.equal(changes, 1);
  assert.equal(lists, 1, 'Melo owns the refresh and checks the server allowlist');
  assert.deepEqual((await client.listTools()).map(tool => tool.name), ['after']);
});
