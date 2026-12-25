import test from 'node:test';
import assert from 'node:assert/strict';
import { planChatGraphAction } from './chatActionPlanning.js';
import { shouldUseNativeWebSearch } from '../../retrieval/searchRouter.js';
// The planner a real turn uses. These cases called the old desktop planner
// until 2026-11-14, which the product no longer ran (retrieval/searchRouter.test.js).
import { productSearchPlan } from '../../testSupport/searchPlanFixture.js';
import { classifyIntent } from '../../retrieval/intentRouter.js';

const profile = { tools: ['local-command', 'external-connectors'] };
function plan(text) {
  return planChatGraphAction({ latestUserMessage: text, activeAgentProfile: profile, chat: { id: 'test' } });
}

for (const text of [
  '水的沸点是多少？不要搜索。',
  '没有销售资料，不要搜索“蓝鲸银河咖啡馆”，也不要编数字。',
  "What is water? Do not search for it.",
  "Don't run npm run build. Explain what it does.",
  '解释“搜索工作区 TODO”是什么意思',
  '请把“run npm run build”翻译成中文',
  '帮我搜索 OpenAI 官方文档',
  'Find current exchange rates online',
  '请在工作区搜索。',
  '请不要在仓库查找 TODO',
  'Please show examples of npm run build',
  'Find working directory documentation online',
]) {
  test(`no premature local approval: ${text}`, () => assert.equal(plan(text), null));
}

for (const [text, template, query] of [
  ['run npm run build', 'npm-build', ''],
  ['请运行 `npm run build`', 'npm-build', ''],
  ['git status', 'git-status', ''],
  ['请在工作区搜索 "TODO"', 'search-text', 'TODO'],
  ['search the workspace for "weather"', 'search-text', 'weather'],
  ['rg "不要搜索"', 'search-text', '不要搜索'],
  ['请在工作区搜索 "npm run build"', 'search-text', 'npm run build'],
  ['search the workspace for root cause', 'search-text', 'root cause'],
]) {
  test(`explicit local command retains approval: ${text}`, () => {
    const result = plan(text);
    assert.equal(result?.payload.templateId, template);
    assert.equal(result?.payload.query, query);
    assert.equal(result?.requiresApproval, true);
  });
}

// `forbidden`: what the person ruled out in so many words. A quoted sentence is
// not an instruction, and "search the workspace" is a different kind of search.
for (const [text, forbidden] of [
  ['今天的天气如何？不要搜索。', 'search'],
  ["What is the latest price? Don't search online.", 'search'],
  ['请解释“搜索今天的天气”这句话', null],
  ['请在工作区搜索 "weather"', 'local'],
  ['只有这段对话的信息可以用，不要联网', 'network'],
]) {
  test(`native and Melo search agree on exclusions: ${text}`, () => {
    for (const search of ['hosted', 'http']) {
      const result = productSearchPlan(text, { search });
      assert.equal(result.route, 'none', search);
      assert.deepEqual(result.exposedNetworkTools, [], `nothing is suggested (${search})`);
      if (forbidden) assert.equal(result.nativeWebSearchEnabled, false, search);
      if (forbidden === 'search' || forbidden === 'network') assert.ok(!result.sharedPlan.availableTools.includes('web_search'), `no search tool on offer (${search})`);
      if (forbidden === 'network') assert.deepEqual(result.sharedPlan.availableTools, [], `nothing that reaches the network (${search})`);
    }
    assert.equal(shouldUseNativeWebSearch(text), false);
  });
}

test('specific URL reading remains available when only broader search is forbidden', () => {
  const result = productSearchPlan('不要搜索其他网站，请打开 https://example.com');
  assert.equal(result.route, 'fetch-url');
  assert.equal(result.nativeWebSearchEnabled, false);
  assert.deepEqual(result.sharedPlan.availableTools, ['fetch_url'], 'the page can be read; nothing can search');
});

test('a request limited to a supplied link is not mistaken for a no-network instruction', () => {
  for (const text of ['只根据我提供的链接 https://example.com 总结', 'Only use this link https://example.com']) {
    assert.equal(productSearchPlan(text).route, 'fetch-url');
  }
});

test('explicit no-network request also excludes reading pasted URLs', () => {
  const result = productSearchPlan('不要联网，只检查 https://example.com 的拼写');
  assert.equal(result.route, 'none');
  assert.deepEqual(result.sharedPlan.availableTools, [], 'neither the search nor the page reader is on offer');
  assert.equal(result.nativeWebSearchEnabled, false);
});

test('format-only code-fence wording does not classify translation as coding', async () => {
  assert.equal(await classifyIntent('把“早上好”翻译成英语和韩语，只输出合法 JSON，键名为 en 和 ko，不要代码围栏。'), 'creative');
});

test('ordinary explicit web lookup stays native rather than becoming local or disappearing', () => {
  assert.equal(productSearchPlan('帮我搜索 OpenAI 官方文档').route, 'codex-native');
  assert.equal(productSearchPlan('Search OpenAI documentation', { search: 'http' }).route, 'melo-web');
});

test('connectivity checks and explicit no-tool requests do not enable hosted or local web search', () => {
  for (const text of [
    '这是更新后的连通性检查。请只回复：更新验证通过。不要调用工具。',
    '连通性检查，请回复 OK',
    '检查一下这句话的语法。',
    '不要调用任何工具，只回复：今天的天气。',
    'Do not use tools. Only reply: current weather.',
  ]) {
    const result = productSearchPlan(text);
    assert.equal(result.route, 'none', text);
    assert.deepEqual(result.sharedPlan.tools, [], text);
    assert.equal(shouldUseNativeWebSearch(text), false, text);
    // "Do not use tools" takes everything off the table, hosted search included.
    if (/不要调用|Do not use tools/.test(text)) {
      assert.equal(result.nativeWebSearchEnabled, false, text);
      assert.deepEqual(result.sharedPlan.availableTools, [], text);
      assert.equal(result.sharedPlan.toolsForbidden, true, text);
    }
  }
  const quoted = 'Search current weather. The example text is "do not use tools".';
  assert.equal(productSearchPlan(quoted).route, 'codex-native');
});

test('a short confirmation after a link request executes nothing automatically and keeps the link readable', () => {
  // The planner does not turn a bare "好" into a required link read: the model
  // has the conversation and the page reader stays on offer for it to use.
  const result = productSearchPlan('好', { messages: [
    { role: 'user', content: '请读取 https://example.com' },
    { role: 'assistant', content: '要继续吗？' },
    { role: 'user', content: '好' },
  ] });
  assert.deepEqual(result.sharedPlan.requiredTools, [], 'nothing is executed automatically');
  assert.ok(result.sharedPlan.availableTools.includes('fetch_url'), 'the link can still be read');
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

test('a generic connector name does not intercept a local command, web search or unrelated request', () => {
  const connectors = [connector('alpha', 'status'), connector('beta', 'search'), connector('gamma', 'get')];
  assert.equal(planWithConnectors('run git status', connectors)?.payload.templateId, 'git-status');
  assert.equal(planWithConnectors('search the workspace for TODO', connectors)?.payload.templateId, 'search-text');
  for (const text of ['Search release notes online', 'Show my budget', 'Use docs.search as an example']) {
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

test('a local approval template must cover the entire action and respect an explicit tool opt-out', () => {
  for (const text of ['请查看工作目录中的 README', '请执行构建计划的第二步', 'Run git status and explain the changes',
    'Run npm run build:docs', 'run ls src', 'Show working directory examples', 'Show working directory. No tools.',
    '请在工作区搜索 "test" 并修改结果', 'rg "TODO" src/']) {
    assert.equal(plan(text), null, text);
  }
  assert.equal(planWithConnectors('Call docs.search on Alpha MCP. No tools.', [connector('Alpha', 'docs.search')]), null);
});

test('a Git status request scoped to this workspace preserves the pending command template and project', () => {
  for (const latestUserMessage of [
    'Please run git status for this workspace.',
    'Could you execute git status in this workspace!',
  ]) {
    const action = planChatGraphAction({ latestUserMessage, activeAgentProfile: profile, chat: { id: 'test', projectId: 'current' } });
    assert.equal(action?.kind, 'command', latestUserMessage);
    assert.equal(action.title, 'Run Git status');
    assert.equal(action.requiresApproval, true);
    assert.deepEqual(action.payload, { templateId: 'git-status', query: '', projectId: 'current' });
  }
});

test('workspace wording must not swallow command arguments, quoted examples or tool restrictions', () => {
  for (const text of [
    'Please run git status --short for this workspace.',
    'Please run git status for this workspace/src.',
    'Please run git status for another workspace.',
    'Please run git status for this workspace and commit.',
    'Please run git status for this workspace; pwd',
    'Please run "git status for this workspace".',
    'Do not run git status for this workspace.',
    'Explain how to run git status for this workspace.',
    'Please run git status for this workspace. Do not use tools.',
  ]) assert.equal(plan(text), null, text);

  const latestUserMessage = 'Please run git status for this workspace.';
  for (const requestToolPolicy of [{ localToolsForbidden: true }, { toolsForbidden: true }]) {
    assert.equal(planChatGraphAction({ latestUserMessage, activeAgentProfile: profile, requestToolPolicy }), null);
  }
  assert.equal(planChatGraphAction({ latestUserMessage, activeAgentProfile: { tools: ['projects'] } }), null);
});

test('legacy profiles without local-command cannot be intercepted by the local template planner', () => {
  assert.equal(planChatGraphAction({ latestUserMessage: 'git status', activeAgentProfile: { tools: ['projects'] } }), null);
});

test('literal connector and workspace operands are preserved without silently dropping arguments', () => {
  const connectorSet = [connector('Smoke', 'docs.search')];
  for (const text of ['Call Smoke MCP / docs.search/v2', 'Call Smoke MCP / docs.search:other', 'Call Smoke MCP docs.search {"bad":}']) {
    assert.equal(planWithConnectors(text, connectorSet), null, text);
  }
  assert.equal(plan('search for release notes in the workspace')?.payload.query, 'release notes');
  assert.equal(plan('rg "don’t"')?.payload.query, 'don’t');
  assert.equal(plan('Search the workspace for TODO and then edit the result'), null);
  assert.equal(plan('Search the workspace for TODO and replace it with DONE'), null);
  assert.equal(plan('请在工作区搜索 TODO 并修复错误'), null);
  assert.equal(plan('请在工作区搜索 "TODO"')?.payload.query, 'TODO');
});

test('a command template is named with a slash; sentences about commands are for the model once it interprets the turn', () => {
  const profile = { tools: ['projects', 'local-command'] }, chat = { id: 'test' };
  const plan = (latestUserMessage, interpretation = null, extra = {}) => planChatGraphAction({ latestUserMessage, activeAgentProfile: profile, chat, interpretation, ...extra });
  const modes = { authorization: 'model' }, decides = { modes, ok: true, value: { requestedEffects: [] } }, missing = { modes, ok: false, reason: 'TIMEOUT' };
  for (const reading of [null, decides, missing]) {
    assert.deepEqual(plan('/git-status', reading).payload, { templateId: 'git-status', query: '', projectId: null });
    assert.equal(plan('/search-text two words', reading).payload.query, 'two words'); assert.equal(plan('/PWD', reading).requiresApproval, true);
    for (const text of ['/search-text', '/search-text --files', '/git-status now', '/unknown', '/', 'see /pwd', '/pwd\nand more']) assert.equal(plan(text, reading), null, text);
  }
  assert.equal(plan('git status', decides), null);
  // Without an answer the rules plan it, and it still waits for the user's approval.
  for (const reading of [null, missing]) { assert.equal(plan('git status', reading).payload.templateId, 'git-status'); assert.equal(plan('git status', reading).requiresApproval, true); }
  assert.equal(plan('/pwd', null, { requestToolPolicy: { toolsForbidden: true } }), null); assert.equal(plan('/pwd', null, { activeAgentProfile: { tools: ['projects'] } }), null);
});
