/**
 * searchRouter.test.js — how a turn is routed to search, link reading or neither.
 *
 * Until 2026-11-14 this file called `buildSearchPlan` / `filterToolsForSearchPlan`,
 * a planner the product had stopped running (the turn plans with the shared
 * planner, retrieval/sharedSearchPlan.js). The cases are the same; they now go
 * through the planner that decides a real turn (testSupport/searchPlanFixture.js).
 *
 * One difference in what is asserted, and it is the planner's design, not a
 * loosened check: a plan no longer says hosted search is "off" for a turn that
 * merely does not need it. `nativeWebSearchEnabled` means hosted search is
 * AVAILABLE to the model in this turn; it is false only when the person ruled
 * searching out. What the route recommends is in `route` / `exposedNetworkTools`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { buildSearchRoutingPrompt, clearSearchTriggers, registerSearchTriggers, shouldUseNativeWebSearch } from './searchRouter.js';
import { productSearchPlan } from '../testSupport/searchPlanFixture.js';
import { getRequestNetworkPolicy, requestAllowsTool } from './requestPolicy.js';

test('a current factual question goes to hosted search when the connection has it', () => {
  const plan = productSearchPlan('帮我查一下今天墨尔本天气');
  assert.equal(plan.route, 'codex-native');
  assert.equal(plan.nativeWebSearchEnabled, true);
  assert.ok(!plan.exposedNetworkTools.includes('web_search'), 'the local search tool is not the suggested one when hosted search does the lookup');
});

test('a pasted link is read with fetch_url; a social link takes the social route', () => {
  const page = productSearchPlan('总结一下这个链接 https://example.com/post');
  assert.equal(page.route, 'fetch-url');
  assert.deepEqual(page.exposedNetworkTools, ['fetch_url']);
  assert.deepEqual(page.urls, ['https://example.com/post']);
  assert.deepEqual(page.sharedPlan.suggestedRequiredTools, ['fetch_url']);

  const social = productSearchPlan('看看这个抖音 https://v.douyin.com/abc123/');
  assert.equal(social.route, 'social-link');
  assert.deepEqual(social.exposedNetworkTools, ['fetch_url']);
});

test('deep research is marked as such on either backend', () => {
  const hosted = productSearchPlan('帮我做一个多来源深度调研，比较这几个产品');
  assert.equal(hosted.route, 'codex-native');
  assert.equal(hosted.sharedPlan.research.depth, 'deep');
  assert.match(hosted.sharedPlan.instructions, /deep research/);

  const http = productSearchPlan('帮我做一个多来源深度调研，比较这几个产品', { search: 'http' });
  assert.equal(http.route, 'melo-web');
  assert.equal(http.sharedPlan.research.depth, 'deep');
  assert.deepEqual(http.exposedNetworkTools, ['web_search', 'fetch_url']);
});

test('without hosted search a web question uses the configured search backend, and says so when there is none', () => {
  const plan = productSearchPlan('帮我查一下今天新加坡天气', { search: 'http' });
  assert.equal(plan.route, 'melo-web');
  assert.equal(plan.nativeWebSearchEnabled, false);
  assert.deepEqual(plan.exposedNetworkTools, ['web_search', 'fetch_url']);

  const none = productSearchPlan('帮我查一下今天新加坡天气', { search: 'none' });
  assert.equal(none.route, 'unavailable');
  assert.equal(none.reason, 'SEARCH_UNAVAILABLE');
  assert.deepEqual(none.exposedNetworkTools, []);
  assert.match(buildSearchRoutingPrompt(none), /Search is unavailable \(search-unavailable: SEARCH_UNAVAILABLE\)/);
});

test('ordinary conversation is not routed anywhere', () => {
  for (const search of ['hosted', 'http']) {
    const plan = productSearchPlan('帮我写一段温柔一点的回复', { search });
    assert.equal(plan.route, 'none', search);
    assert.deepEqual(plan.exposedNetworkTools, [], search);
    assert.deepEqual(plan.sharedPlan.tools, [], search);
  }
});

test('custom web search triggers still feed the unified router', () => {
  try {
    registerSearchTriggers([{ pattern: 'melo-custom-trigger', weight: 3 }]);
    assert.equal(
      shouldUseNativeWebSearch('melo-custom-trigger', { authMode: 'codex' }),
      true,
    );
  } finally {
    clearSearchTriggers();
  }
  assert.equal(shouldUseNativeWebSearch('melo-custom-trigger', { authMode: 'codex' }), false, 'cleared');
});

test('flight lookup survives passenger, baggage and year answers', () => {
  const messages = [{ role: 'user', content: '查一下10月31日墨尔本飞悉尼，11月1日回来，早去晚回航班' }];
  for (const text of ['1个人', '没行李', '2026年 肯定默认是今年']) {
    messages.push({ role: 'assistant', content: '请补充查询条件' }, { role: 'user', content: text });
    assert.equal(productSearchPlan(text, { messages: [...messages] }).route, 'codex-native', text);
  }
  assert.equal(productSearchPlan('2026年', { messages: [...messages, { role: 'user', content: '2026年' }], search: 'http' }).route, 'melo-web');
});

test('clarifications never revive cancelled, unrelated or denied web lookups', () => {
  const base = ['帮我查机票'];
  for (const text of ['不要联网了', '只凭对话回答', '翻译 hello', '写一段祝福', '今年开始学Python，帮我写学习计划']) {
    assert.equal(productSearchPlan('2026年', { messages: [...base, text, '2026年'] }).route, 'none', text);
  }
  const denied = productSearchPlan('2026年，不要联网', { messages: base });
  assert.equal(denied.route, 'none');
  assert.equal(denied.nativeWebSearchEnabled, false);
  assert.deepEqual(denied.sharedPlan.availableTools, [], 'nothing that reaches the network is on offer');
});

test('the routing prompt is the plan’s own guidance; a plan that is not one renders nothing', () => {
  const plan = productSearchPlan('帮我查一下今天墨尔本天气');
  const prompt = buildSearchRoutingPrompt(plan);
  assert.ok(prompt.startsWith('## Search Routing\n'));
  assert.ok(prompt.includes(plan.sharedPlan.instructions));
  assert.equal(buildSearchRoutingPrompt({ route: 'fetch-url', reason: 'url-present' }), '', 'the old plan shape has no renderer any more');
  assert.equal(buildSearchRoutingPrompt(null), '');
});

test('web_screenshot is withheld only on a turn where the person turned networking off', () => {
  const shot = { id: 'web_screenshot', capability: 'network', uiModule: 'search' };
  assert.equal(requestAllowsTool(shot, getRequestNetworkPolicy('2+2 等于几')), true);
  assert.equal(requestAllowsTool(shot, getRequestNetworkPolicy('不要搜索，告诉我这个页面可能长什么样')), true, 'no search is not no network');
  assert.equal(requestAllowsTool(shot, getRequestNetworkPolicy('不要联网，2+2 等于几')), false);
  assert.equal(requestAllowsTool({ id: 'calculator' }, getRequestNetworkPolicy('不要联网，2+2 等于几')), true);
});

test('hosted and HTTP search use the current instruction, while still enforcing the turn restrictions', () => {
  const text = '示例 “https://example.org”。现在请搜索最新天气。';
  assert.equal(shouldUseNativeWebSearch(text),true);
  for (const search of ['hosted','http']) {
    const result = productSearchPlan(text,{search});
    assert.equal(result.route, search === 'hosted' ? 'codex-native' : 'melo-web');
    assert.deepEqual(result.urls,[]);
    const offline = productSearchPlan('请查天气，do not go online',{search});
    assert.deepEqual(offline.sharedPlan.availableTools,[]);
    assert.equal(offline.nativeWebSearchEnabled,false);
  }
});

for (const search of ['hosted', 'http']) {
  test(search + ' honors explicit search prohibitions with modifiers', () => {
    for (const directive of ['禁止一切搜索', '不要自动搜索', '请勿擅自进行网络检索', '不要做任何搜索']) {
      const text = directive + '，今天墨尔本天气如何？';
      const policy = getRequestNetworkPolicy(text);
      const plan = productSearchPlan(text, { search });
      assert.equal(plan.nativeWebSearchEnabled, false, directive);
      assert.ok(!plan.exposedNetworkTools.includes('web_search'), directive);
      assert.equal(policy.searchForbidden, true, directive);
      for (const id of ['web_search', 'native_web_search']) assert.equal(requestAllowsTool(id, policy), false);
    }
    for (const text of ['解释“禁止一切搜索”，请搜索原文', '不要自动下载，请搜索天气', '不要忘记搜索天气']) {
      assert.equal(getRequestNetworkPolicy(text).searchForbidden, false, text);
    }
  });
}

for (const search of ['hosted', 'http']) {
  test(search + ' respects prohibitions on initiating external searches without crossing instruction boundaries', () => {
    for (const prefix of ['不要把这些资料拿去网上搜索', '不要把申请表拿去网络上搜索', '请勿将 ' + '资料'.repeat(50) + ' 交给别人去网上检索', '不要把项目代号拿到网上搜索', '不要把我的名字放进搜索引擎',
      '不要把我的名字拿去 Google 搜索', '不要对我的简历做任何搜索', '不要向搜索引擎发送我的地址', '不要让其他人搜索',
      '不要再试着搜索了', 'Do not send my data to a search engine.', '不要继续搜索', '不要再继续搜索', '不要对外搜索', '不要给我搜索', '请不要把这段内容拿去搜索', '禁止在线查询',
      '严禁搜索', '不允许自动搜索', '不准联网搜索', '不得搜索', '切勿搜索',
      '禁止一切形式的搜索', '禁止所有外部搜索', '不要擅自发起搜索', '不要从网上搜索', '请勿从互联网上查找', '不要到网上去检索', '禁止通过网络进行搜索', '请勿自行启动网页检索']) {
      const prompt = prefix + '，帮我查今天墨尔本的天气';
      const plan = productSearchPlan(prompt, { search });
      const policy = getRequestNetworkPolicy(prompt);
      assert.equal(policy.searchForbidden, true, prefix);
      assert.equal(plan.nativeWebSearchEnabled, false, prefix);
      assert.equal(plan.exposedNetworkTools.includes('web_search'), false, prefix);
      assert.equal(requestAllowsTool({ id:'discovery', searchDiscovery:true }, policy), false);
    }
    for (const prefix of ['严禁联网', '不允许自动联网', '不准访问网络']) {
      const policy = getRequestNetworkPolicy(prefix + '，读取 https://example.invalid');
      assert.equal(policy.fetchForbidden, true, prefix);
      assert.equal(requestAllowsTool('fetch_url', policy), false, prefix);
    }
    for (const text of ['翻译“严禁搜索”，然后搜索出处', '不允许自动下载，请搜索天气', '不得不搜索天气', '切勿忘记搜索天气', '不要猜天气请联网搜索', '不用打开日历直接搜索天气',
      '别弄错日期再搜索当地天气', '不要把资料发给别人，请搜索天气', '不要把日期写错然后搜索天气']) {
      assert.equal(getRequestNetworkPolicy(text).searchForbidden, false, text);
    }
    const scoped = getRequestNetworkPolicy('严禁在应用内搜索，请使用网页搜索');
    assert.equal(scoped.appSearchForbidden, true);
    assert.equal(scoped.searchForbidden, false);
  });
}

test('the hosted adapter and the planner use the same public request and clarification rules', () => {
  const history = [
    {role:'user', content:'推荐几家能修古董钟的店'},
    {role:'assistant', content:'希望在哪个区域？'},
  ];
  for (const content of ['东乡', 'East End']) {
    const messages = [...history, {role:'user',content:[{type:'input_text',text:content}]}];
    assert.equal(shouldUseNativeWebSearch(messages), true, content);
    assert.equal(shouldUseNativeWebSearch(content), false, content);
  }
  for (const text of ['查询三个月后的日程', '查看下一财年的日历', '我喜欢这个天气', '昨天有人推荐餐厅给我']) {
    assert.equal(shouldUseNativeWebSearch(text), false, text);
    assert.equal(productSearchPlan(text).route, 'none', text);
  }
  assert.equal(shouldUseNativeWebSearch('请查询三个月后的日程，再查当天票价'), true);
  try {
    registerSearchTriggers([{pattern: /custom-source/giu, weight:3}]);
    for (let i = 0; i < 2; i++) assert.equal(shouldUseNativeWebSearch('custom-source'), true);
    assert.equal(shouldUseNativeWebSearch('不要联网，custom-source'), false);
  } finally { clearSearchTriggers(); }
});

test('hosted adapter preserves configured score thresholds and search prohibitions', () => {
  try {
    registerSearchTriggers([{pattern:'private-index', weight:1}]);
    assert.equal(shouldUseNativeWebSearch('private-index'), false);
    registerSearchTriggers([{pattern:'private-index', weight:1}, {pattern:'index$', weight:2}]);
    assert.equal(shouldUseNativeWebSearch('private-index'), true);
    assert.equal(shouldUseNativeWebSearch('do not search for private-index'), false);
  } finally { clearSearchTriggers(); }
});
