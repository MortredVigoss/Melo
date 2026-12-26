// "Do not go online" holds for tools whose program runs on this computer and goes online by itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMcpTool, buildEffectiveMcpServers } from './manager.js';
import { requestAllowsTool, usesNetwork } from '../../shared/agent/retrieval/requestPolicy.js';
import { toolCapabilityAllowed } from '../domain/agent/capabilities.js';
import { createTurnToolPolicy } from '../services/chat/execution/turnToolPolicy.js';
import { initialTurnPolicy } from '../../shared/agent/turnAccess.js';
import { executeTool } from '../testSupport/directAgentFixture.js';
import { createRequestContext } from '../runtime/requestContext.js';

const OFFLINE = { fetchForbidden: true, searchForbidden: true };
const presets = buildEffectiveMcpServers({}, { enablePlaywrightMcp: true, enableAntvChartMcp: true, enableMarkdown2PdfMcp: true, enableMermaidMcp: true });
const toolOf = (server, network, calls = []) => buildMcpTool(server, { name: 'work', inputSchema: { type: 'object', properties: {} } },
  { network, callTool: async () => { calls.push(server); return { content: [{ type: 'text', text: 'ran' }] }; } });

test('every built-in program says whether it goes online, and only local ones run offline', () => {
  const allowed = {};
  for (const [server, { network }] of Object.entries(presets)) {
    assert.equal(typeof network, 'boolean', server);
    const tool = toolOf(server, network);
    allowed[server] = requestAllowsTool(tool, OFFLINE, {});
    assert.equal(usesNetwork(tool, {}), !allowed[server], server);
    assert.equal(requestAllowsTool(tool, {}, {}), true, `${server} without a limit`);
    assert.equal(toolCapabilityAllowed(tool.id, { mcpServers: [server], network: false }, {}, tool), allowed[server], `${server} for an Agent without network access`);
  }
  assert.deepEqual(allowed, { playwright: false, 'antv-chart': false, markdown2pdf: true, mermaid: false });
});

test("a program of the user's own counts as online until the configuration says that it is local", () => {
  assert.equal(requestAllowsTool(toolOf('mine', undefined), OFFLINE, {}), false);
  assert.equal(requestAllowsTool(toolOf('mine', false), OFFLINE, {}), true);
  assert.equal(requestAllowsTool('mcp:mine:work', OFFLINE), false, 'a bare name carries no such statement');
  // It is still a tool on this device for the opposite limit, and an Agent's network switch does not hide it.
  assert.equal(requestAllowsTool(toolOf('mine', undefined), { localToolsForbidden: true }, {}), false);
  assert.equal(toolCapabilityAllowed('mcp:mine:work', { mcpServers: ['mine'], network: false }, {}, toolOf('mine', undefined)), true);
});

test('under the limit a call is refused before it reaches the program, and a local tool stays offered', async () => {
  const calls = [], online = toolOf('playwright', true, calls), local = toolOf('markdown2pdf', false, calls);
  const run = tool => executeTool(tool, {}, { requestContext: Object.freeze({ ...createRequestContext({ chatId: 'c' }), turnBinding: { role: 'main', project: null, taskId: null }, requestToolPolicy: OFFLINE }), chatId: 'c', sseEmitter: () => {} });
  assert.equal((await run(online)).error, 'REQUEST_TOOL_DENIED');
  assert.deepEqual(calls, []);
  const tools = [online, local];
  const policy = createTurnToolPolicy({
    graphState: { promptTools: tools, visibleToolIds: tools.map(tool => tool.id), mcpTools: tools, promptSections: [], searchPlan: { availableTools: [], network: {} } },
    config: { toolCalling: 'legacy' }, delegatedModelConfig: { model: 'fixture' }, assignments: [], env: {}, latestUserMessage: 'x', context: { requestToolPolicy: { ...initialTurnPolicy(), ...OFFLINE } },
  });
  assert.deepEqual([policy.initialToolIds.includes(online.id), policy.initialToolIds.includes(local.id)], [false, true]);
});
