import test from 'node:test';
import assert from 'node:assert/strict';

import { buildSearchRoutingPrompt, clearSearchTriggers, registerSearchTriggers, shouldUseNativeWebSearch } from './searchRouter.js';
import { productSearchPlan } from '../testSupport/searchPlanFixture.js';
import { getRequestNetworkPolicy, requestAllowsTool } from './requestPolicy.js';

test('model-driven plan exposes full authorized capabilities regardless of query phrasing', () => {
  const hosted = productSearchPlan('帮我查一下今天墨尔本天气');
  assert.equal(hosted.route, 'auto');
  assert.equal(hosted.nativeWebSearchEnabled, true);
  assert.deepEqual(hosted.exposedNetworkTools, ['fetch_url']);

  const page = productSearchPlan('总结一下这个链接 https://example.com/post');
  assert.equal(page.route, 'auto');
  assert.deepEqual(page.urls, ['https://example.com/post']);
  assert.ok(page.exposedNetworkTools.includes('fetch_url'));

  const http = productSearchPlan('帮我查一下今天新加坡天气', { search: 'http' });
  assert.equal(http.route, 'auto');
  assert.equal(http.nativeWebSearchEnabled, false);
  assert.deepEqual(http.exposedNetworkTools, ['web_search', 'fetch_url']);

  const none = productSearchPlan('帮我查一下今天新加坡天气', { search: 'none' });
  assert.equal(none.route, 'auto');
  assert.equal(none.nativeWebSearchEnabled, false);
  assert.deepEqual(none.exposedNetworkTools, ['fetch_url']);
});

test('negation phrases never strip authorized tools via regex', () => {
  const denied = productSearchPlan('2026年，不要联网');
  assert.equal(denied.route, 'auto');
  assert.equal(denied.nativeWebSearchEnabled, true);
  assert.ok(denied.sharedPlan.availableTools.includes('fetch_url'));
  const shot = { id: 'web_screenshot', capability: 'network', uiModule: 'search' };
  assert.equal(requestAllowsTool(shot, getRequestNetworkPolicy('2+2 等于几')), true);
  assert.equal(requestAllowsTool(shot, getRequestNetworkPolicy('不要联网')), true);
});

test('custom web search triggers still feed shouldUseNativeWebSearch', () => {
  try {
    registerSearchTriggers([{ pattern: 'melo-custom-trigger', weight: 3 }]);
    assert.equal(shouldUseNativeWebSearch('melo-custom-trigger', { authMode: 'codex' }), true);
  } finally {
    clearSearchTriggers();
  }
  assert.equal(shouldUseNativeWebSearch('melo-custom-trigger', { authMode: 'codex' }), false, 'cleared');
});

test('buildSearchRoutingPrompt renders nothing when plan has no routing instructions', () => {
  const plan = productSearchPlan('帮我查一下今天墨尔本天气');
  assert.equal(buildSearchRoutingPrompt(plan), '');
  assert.equal(buildSearchRoutingPrompt({ route: 'fetch-url', reason: 'url-present' }), '');
  assert.equal(buildSearchRoutingPrompt(null), '');
});
