import test from 'node:test';
import assert from 'node:assert/strict';
import { planRequest } from '../search.js';
import { requestAllowsTool } from '../retrieval/requestPolicy.js';
import { createSearchRouter } from '../retrieval/searchRouter.js';
import { connectorTraits, POST_READER_TOOLS } from '../media/connectorTraits.js';
import { startGoal, goalCandidate } from '../goal.js';

const all = ['web_search', 'fetch_url', 'phone_use'];
const http = { search: { backend: 'http', endpoint: 'https://search.invalid' } };
const read = (value = {}, mode = 'model') => ({ modes: { routing: mode }, ok: true, value: { needsCurrentData: false, urlsToRead: [], ...value } });
const plan = (text, value, { names = all, capabilities = {}, config = http, messages } = {}) => planRequest({ text, messages, config, capabilities: { executors: names, grants: names, ...capabilities }, interpretation: value && read(value) });

test('a lookup is planned because the interpretation says so, in any language, and only then', () => {
  const text = 'Ist die Bäckerei am Hafen gerade geöffnet';
  assert.equal(plan(text).route, 'none');
  const wanted = plan(text, { needsCurrentData: true });
  assert.deepEqual([wanted.route, wanted.tools, wanted.research], ['http-search', ['web_search', 'fetch_url'], { depth: 'standard', navigate: false }]);
  assert.equal(plan('latest news today', { needsCurrentData: false }).route, 'none');
  const open = plan('latest news today', { needsCurrentData: null });
  assert.deepEqual([open.route, open.tools, open.availableTools.includes('web_search')], ['none', [], true], 'an open field suggests nothing and leaves the choice to the model');
  assert.deepEqual(planRequest({ text, config: http, capabilities: { executors: all, grants: all }, interpretation: read({ needsCurrentData: true }, 'shadow') }), plan(text));
});

test('availability stays a fact about the host', () => {
  const need = { needsCurrentData: true };
  assert.equal(plan('x', need, { names: ['fetch_url'] }).reason, 'SEARCH_NOT_GRANTED');
  assert.equal(plan('x', need, { config: {} }).reason, 'SEARCH_UNAVAILABLE');
  const hosted = plan('x', need, { capabilities: { hostedSearch: 'verified' }, config: {} });
  assert.deepEqual([hosted.route, hosted.nativeSearchAvailable], ['hosted-search', true]);
  assert.equal(plan('x', need, { capabilities: { browserSearch: true }, config: { search: { browserFallback: true } } }).route, 'browser-search');
  assert.deepEqual(plan('lies https://example.com/a', { urlsToRead: ['https://example.com/a'] }).tools, ['fetch_url']);
  assert.equal(plan('lies https://example.com/a', { urlsToRead: ['https://example.com/a'] }, { names: ['web_search'] }).reason, 'FETCH_UNAVAILABLE');
  assert.equal(plan('was bedeutet diese Adresse https://example.com/a', {}).route, 'none', 'an address that is only discussed is not read');
});

test('limits and device work are not reopened by the interpretation', () => {
  const offline = plan('do not go online', { needsCurrentData: true, urlsToRead: ['https://example.com/a'] });
  assert.deepEqual([offline.route, offline.urls, offline.availableTools], ['none', [], ['phone_use']]);
  assert.equal(plan('do not search', { needsCurrentData: true }).route, 'none');
  assert.equal(plan('Open Google Maps', { needsCurrentData: false }).route, 'phone', 'device work keeps the decision of its own family');
});

test('the plan names no platform, and a retry keeps its task', () => {
  const social = plan('小红书上有什么推荐', { needsCurrentData: true });
  assert.equal(social.route, 'http-search'); assert.doesNotMatch(social.instructions, /xiaohongshu|douyin|\.com/i);
  const messages = [{ role: 'user', content: 'latest news today' }, { role: 'assistant', content: 'failed' }, { role: 'user', content: '重试' }];
  const retry = plan('重试', { needsCurrentData: true }, { messages });
  assert.deepEqual([retry.route, retry.resolvedGoal], ['http-search', 'latest news today\n重试']); assert.match(retry.instructions, /explicitly retries/);
});

test('hosted search follows the reading of the same message only', () => {
  let context = { interpretation: { ...read({ needsCurrentData: true }), text: 'offen?' } };
  const { shouldUseNativeWebSearch } = createSearchRouter({ currentRequestContext: () => context });
  assert.equal(shouldUseNativeWebSearch('offen?'), true); assert.equal(shouldUseNativeWebSearch('another task of a member'), false);
  context = { ...context, requestToolPolicy: { searchForbidden: true } };
  assert.equal(shouldUseNativeWebSearch('offen?'), false);
  context = { interpretation: { modes: { routing: 'model' }, ok: false, text: 'latest news today' } };
  assert.equal(shouldUseNativeWebSearch('latest news today'), true, 'without a reading the rules decide');
  context = { ...context, requestToolPolicy: { networkUnconfirmed: true } }; assert.equal(shouldUseNativeWebSearch('latest news today'), false, 'but a hosted search cannot ask first');
});

test('shipped connectors are described once and keep every restriction', () => {
  assert.equal(connectorTraits('mcp:other:search_x'), null); assert.equal(connectorTraits('web_search'), null); assert.equal(connectorTraits('mcp:constructor:x'), null);
  assert.ok(POST_READER_TOOLS.length > 5);
  for (const id of POST_READER_TOOLS) {
    const traits = connectorTraits(id);
    assert.equal(requestAllowsTool(id, { fetchForbidden: true }), false, id);
    assert.equal(requestAllowsTool(id, { searchForbidden: true }), !traits.discovery, id);
    assert.equal(requestAllowsTool(id, { publicSocialOnly: true }), !traits.account, id);
    assert.equal(requestAllowsTool(id, { localToolsForbidden: true }), true, id);
  }
});

test('a goal requires evidence for a lookup that the interpretation found', () => {
  const text = 'Ist die Bäckerei gerade geöffnet', messages = [{ role: 'user', content: text }];
  const started = value => startGoal(text, 'g', messages, value);
  assert.equal(started(read({ needsCurrentData: true })).lookupRequired, true);
  assert.equal('lookupRequired' in started(null), false);
  const news = 'latest news today', missing = { modes: { routing: 'model' }, ok: false };
  assert.deepEqual([startGoal(news, 'g', []).lookupRequired, startGoal(news, 'g', [], missing).lookupRequired, startGoal(news, 'g', [], missing).lookupRead], [true, true, undefined], 'without a reading the rules find the lookup');
  const check = value => goalCandidate(started(value), { reply: 'Ja.', tools: ['web_search'], research: true, context: { messages } }).evidenceRequired;
  assert.equal(check(read({ needsCurrentData: true })), true); assert.equal(check(read()), false);
});
