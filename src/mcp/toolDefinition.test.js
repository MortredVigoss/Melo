// One faulty tool costs that tool, never the server's other tools or the chat.
import test from 'node:test';
import assert from 'node:assert/strict';
import { connectMcpServer, disconnectMcpServer, mcpConnectionStates } from './manager.js';
import { readDefinition } from './toolDefinition.js';
import { toolsForAgent, getAllMcpTools } from '../tools/mcpRegistry.js';
import { createFunctionCallingSession } from '../tools/functionCalling.js';

const object = (properties = {}) => ({ type: 'object', properties });
const TOOLS = [
  { name: 'good', description: 'ok', inputSchema: object({ a: { type: 'string' } }) },
  { name: 'no_schema' },
  { name: 'no_type', inputSchema: { properties: { a: { type: 'string' } } } },
  { name: 'odd_description', description: { a: 1 }, inputSchema: object() },
  { name: 'odd_output', inputSchema: object(), outputSchema: { type: 'array' } },
  { name: 'string_root', inputSchema: { type: 'string' } },
  { name: 'wrong_type', inputSchema: object({ a: { type: 'strin' } }) },
  { name: 'dead_reference', inputSchema: object({ a: { $ref: '#/nowhere' } }) },
  { inputSchema: object() },
  { name: 'good', inputSchema: object({ b: {} }) },
  'text',
];

test('a server with faulty definitions connects; the usable tools reach the model and the others are named', async t => {
  const id = 'faulty';
  t.after(() => disconnectMcpServer(id));
  t.mock.method(console, 'warn', () => {});
  const script = `import { createInterface } from 'node:readline';
    createInterface({ input: process.stdin }).on('line', line => { const q = JSON.parse(line); if (q.id === undefined) return;
      const result = q.method === 'tools/list' ? { tools: JSON.parse(process.env.TOOLS) } : { protocolVersion: '2025-11-25', serverInfo: { name: 'f', version: '1' }, capabilities: { tools: {} } };
      console.log(JSON.stringify({ jsonrpc: '2.0', id: q.id, result })); });`;
  const connection = await connectMcpServer(id, { command: process.execPath, args: ['--input-type=module', '-e', script], env: { TOOLS: JSON.stringify(TOOLS) }, cwd: null });
  assert.equal(connection.connected, true, connection.error);
  const state = mcpConnectionStates()[id];
  assert.deepEqual(state.tools.map(name => name.replace('mcp__faulty__', '')), ['good', 'no_schema', 'no_type', 'odd_description', 'odd_output']);
  assert.deepEqual(state.skippedTools.map(tool => tool.name), ['string_root', 'wrong_type', 'dead_reference', '', 'good', '']);
  for (const tool of state.skippedTools) assert.ok(tool.reason);
  const offered = toolsForAgent({ capabilities: { mcpServers: [id] } });
  assert.equal(offered.length, 5);
  for (const authMode of ['codex', 'api-key']) assert.equal(createFunctionCallingSession({ authMode, toolCalling: 'native' }, getAllMcpTools()).definitions.length, 5);
});

test('a missing schema means a tool without arguments', () => {
  assert.deepEqual(readDefinition({ name: 'x' }).definition.inputSchema, object());
  assert.match(readDefinition({ name: 'x', inputSchema: { type: 'object', properties: [] } }).problem, /properties/);
});
