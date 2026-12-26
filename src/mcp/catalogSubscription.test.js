import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Readable } from 'node:stream';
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
  const web = createServer(async (request, response) => {
    const body = ['GET', 'HEAD'].includes(request.method) ? undefined : await Readable.toWeb(request);
    const answer = await handler.fetch(new Request(`http://localhost${request.url}`, { method: request.method, headers: request.headers, body, duplex: 'half' }));
    response.writeHead(answer.status, Object.fromEntries(answer.headers)); response.flushHeaders();
    if (answer.body) Readable.fromWeb(answer.body).on('error', () => response.destroy()).pipe(response); else response.end();
  });
  web.listen(0, '127.0.0.1'); await once(web, 'listening');
  t.after(() => { web.closeAllConnections(); web.close(); });
  const client = new McpStdioClient({ url: `http://127.0.0.1:${web.address().port}/mcp`, onToolsChanged: () => { changes++; } });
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
