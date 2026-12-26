import test from 'node:test';
import assert from 'node:assert/strict';
import { planChatGraphAction } from './chatActionPlanning.js';

const profile = { tools: ['local-command', 'external-connectors'] };

// The model understands sentences; it runs a command through its tool, where the user approves it.
test('a sentence about a command or a search never becomes an approval before the model has read it', () => {
  for (const text of ['git status', 'run npm run build', '请运行 `npm run build`', 'rg "TODO"', '请在工作区搜索 "TODO"', '帮我搜索 OpenAI 官方文档',
    '水的沸点是多少？不要搜索。', "Don't run npm run build. Explain what it does.", '解释“搜索工作区 TODO”是什么意思']) {
    assert.equal(planChatGraphAction({ latestUserMessage: text, activeAgentProfile: profile, chat: { id: 'test' } }), null, text);
  }
});

test('explicit Use connector command still queues approval, never silently executes', () => {
  const result = planChatGraphAction({
    latestUserMessage: 'Use docs.search on Smoke MCP to look up guidance.', activeAgentProfile: profile, chat: { id: 'test' },
    agentConnectors: [{ id: 'smoke', name: 'Smoke MCP', type: 'external-mcp', enabled: true, manifest: { tools: [{ name: 'docs.search' }] } }],
  });
  assert.equal(result?.kind, 'external-tool');
  assert.equal(result?.requiresApproval, true);
  const quoted = planChatGraphAction({
    latestUserMessage: 'Use "docs.search" as a literal string.', activeAgentProfile: profile, chat: { id: 'test' },
    agentConnectors: [{ id: 'smoke', name: 'Smoke MCP', type: 'external-mcp', enabled: true, manifest: { tools: [{ name: 'docs.search' }] } }],
  });
  assert.equal(quoted, null);
});

function connector(id, toolName) {
  return { id, name: id + ' MCP', type: 'external-mcp', enabled: true, manifest: { tools: [{ name: toolName }] } };
}
function planWithConnectors(text, connectors) {
  return planChatGraphAction({ latestUserMessage: text, activeAgentProfile: profile, agentConnectors: connectors });
}

test('a generic connector name does not intercept an unrelated request', () => {
  const connectors = [connector('alpha', 'status'), connector('beta', 'search'), connector('gamma', 'get')];
  for (const text of ['Search release notes online', 'Show my budget', 'Use docs.search as an example', 'run git status']) {
    assert.equal(planWithConnectors(text, connectors), null, text);
  }
});

test('only the exact, unambiguous connector target can request approval', () => {
  const connectors = [connector('Alpha', 'docs.search'), connector('Beta', 'docs.search')];
  for (const text of ['Use docs.search on Beta MCP to look up guidance', '请调用 Beta MCP / docs.search {"query":"alpha"}']) {
    const action = planWithConnectors(text, connectors);
    assert.equal(action?.payload.connectorId, 'Beta');
    assert.equal(action?.requiresApproval, true);
  }
  for (const text of ['Call docs.search', 'Call docs.search on Missing MCP', 'Use docs.search_extended on Alpha MCP']) {
    assert.equal(planWithConnectors(text, connectors), null, text);
  }
  assert.deepEqual(planWithConnectors('Call docs.search {"query":"Beta MCP"}', connectors.slice(0, 1))?.payload.input, { query: 'Beta MCP' });
});

test('an operand that is not exactly a tool name is left to the model', () => {
  for (const text of ['Call Smoke MCP / docs.search/v2', 'Call Smoke MCP / docs.search:other', 'Call Smoke MCP docs.search {"bad":}']) {
    assert.equal(planWithConnectors(text, [connector('Smoke', 'docs.search')]), null, text);
  }
});

test('a command template is named with a slash', () => {
  const profile = { tools: ['projects', 'local-command'] };
  const plan = (latestUserMessage, extra = {}) => planChatGraphAction({ latestUserMessage, activeAgentProfile: profile, chat: { id: 'test', projectId: 'current' }, ...extra });
  assert.deepEqual(plan('/git-status').payload, { templateId: 'git-status', query: '', projectId: 'current' });
  assert.equal(plan('/search-text two words').payload.query, 'two words'); assert.equal(plan('/PWD').requiresApproval, true);
  for (const text of ['/search-text', '/search-text --files', '/git-status now', '/unknown', '/', 'see /pwd', '/pwd\nand more']) assert.equal(plan(text), null, text);
  for (const requestToolPolicy of [{ toolsForbidden: true }, { localToolsForbidden: true }]) assert.equal(plan('/pwd', { requestToolPolicy }), null);
  assert.equal(plan('/pwd', { activeAgentProfile: { tools: ['projects'] } }), null);
});
