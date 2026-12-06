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

// Never strip authorized tools based on regex negation words; model chooses from full tool set.
for (const text of [
  '今天的天气如何？不要搜索。',
  "What is the latest price? Don't search online.",
  '请解释“搜索今天的天气”这句话',
  '请在工作区搜索 "weather"',
  '只有这段对话的信息可以用，不要联网',
]) {
  test(`model-driven plan keeps authorized tools available: ${text}`, () => {
    const hosted = productSearchPlan(text, { search: 'hosted' });
    assert.equal(hosted.route, 'auto');
    assert.equal(hosted.nativeWebSearchEnabled, true);
    assert.ok(hosted.sharedPlan.availableTools.includes('fetch_url'));
    const http = productSearchPlan(text, { search: 'http' });
    assert.equal(http.route, 'auto');
    assert.ok(http.sharedPlan.availableTools.includes('web_search'));
    assert.ok(http.sharedPlan.availableTools.includes('fetch_url'));
  });
}

test('URL extraction works regardless of surrounding wording', () => {
  for (const text of [
    '不要搜索其他网站，请打开 https://example.com',
    '只根据我提供的链接 https://example.com 总结',
    'Only use this link https://example.com',
    '不要联网，只检查 https://example.com 的拼写',
  ]) {
    const result = productSearchPlan(text);
    assert.equal(result.route, 'auto', text);
    assert.deepEqual(result.urls, ['https://example.com'], text);
    assert.ok(result.sharedPlan.availableTools.includes('fetch_url'), text);
  }
});

test('format-only code-fence wording does not classify translation as coding', async () => {
  assert.equal(await classifyIntent('把“早上好”翻译成英语和韩语，只输出合法 JSON，键名为 en 和 ko，不要代码围栏。'), 'creative');
});

test('ordinary explicit web lookup keeps authorized capabilities', () => {
  assert.equal(productSearchPlan('帮我搜索 OpenAI 官方文档').nativeWebSearchEnabled, true);
  assert.ok(productSearchPlan('Search OpenAI documentation', { search: 'http' }).exposedNetworkTools.includes('web_search'));
});

test('connectivity checks and negation phrases never strip authorized tools via regex', () => {
  for (const text of [
    '这是更新后的连通性检查。请只回复：更新验证通过。不要调用工具。',
    '连通性检查，请回复 OK',
    '检查一下这句话的语法。',
    '不要调用任何工具，只回复：今天的天气。',
    'Do not use tools. Only reply: current weather.',
  ]) {
    const result = productSearchPlan(text);
    assert.equal(result.route, 'auto', text);
    assert.equal(result.sharedPlan.toolsForbidden, false, text);
    assert.ok(result.sharedPlan.availableTools.includes('fetch_url'), text);
  }
  const quoted = 'Search current weather. The example text is "do not use tools".';
  assert.equal(productSearchPlan(quoted).nativeWebSearchEnabled, true);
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
