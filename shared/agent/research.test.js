import test from 'node:test';
import assert from 'node:assert/strict';
import { planRequest, actionEvidence } from './search.js';
import { publicLookupRequest } from './retrieval/publicLookupIntent.js';

const capabilities = { executors: ['web_search', 'fetch_url', 'phone_use'], grants: ['web_search', 'fetch_url', 'phone_use'], hostedSearch: 'unknown' };
const config = { search: { backend: 'http', endpoint: 'https://search.fixture.invalid' } };
const plan = (text, extra = {}) => planRequest({ text, capabilities, config, ...extra });

test('full authorized tool set is always offered regardless of phrasing or negation words', () => {
  const messages = [{ role: 'user', content: '打开汽水音乐，搜索牡丹亭播放' }, { role: 'assistant', content: '我没有手机工具，请手动操作。' }];
  for (const text of [
    '再次重试', '还是不行，你继续弄', '换一种方式呢', '下一步', '你好', '1+1',
    '不要操作手机，搜索餐厅', '不要调用工具', '只根据已有对话回答，不联网', 'no tools please',
    '不要搜索，但读取 https://example.test/a', 'Quel temps fera-t-il au concert ?',
  ]) {
    const result = plan(text, { messages });
    assert.equal(result.route, 'auto', text);
    assert.equal(result.toolsForbidden, false, text);
    assert.ok(result.availableTools.includes('phone_use'), text);
    assert.ok(result.availableTools.includes('web_search'), text);
    assert.ok(result.availableTools.includes('fetch_url'), text);
    assert.deepEqual(result.requiredTools, [], text);
    assert.deepEqual(result.toolDependencies, {}, text);
  }
});

test('only real grants, executors, and valid runtime config gate tools', () => {
  const noPhone = plan('打开设置', { capabilities: { ...capabilities, grants: ['web_search', 'fetch_url'] } });
  assert.ok(!noPhone.availableTools.includes('phone_use'));
  assert.ok(noPhone.availableTools.includes('web_search'));

  const noSearchConfig = plan('搜索餐厅', { config: {} });
  assert.ok(!noSearchConfig.availableTools.includes('web_search'));
  assert.ok(noSearchConfig.availableTools.includes('fetch_url'));
  assert.ok(noSearchConfig.availableTools.includes('phone_use'));

  const invalidSearchEndpoint = plan('1+1', { config: { search: { backend: 'http', endpoint: 'invalid' } } });
  assert.ok(!invalidSearchEndpoint.availableTools.includes('web_search'));

  const hosted = plan('今天天气', { capabilities: { ...capabilities, hostedSearch: 'verified' }, config: {} });
  assert.equal(hosted.nativeSearchAvailable, true);
  assert.equal(hosted.backend, 'hosted');

  const noGrantHosted = plan('今天天气', { capabilities: { executors: ['web_search'], grants: [], hostedSearch: 'verified' }, config: {} });
  assert.equal(noGrantHosted.nativeSearchAvailable, false);
  assert.deepEqual(noGrantHosted.availableTools, []);
});

test('URLs are extracted from the current request or recent messages without keyword routing', () => {
  assert.deepEqual(plan('读取 https://example.com/menu').urls, ['https://example.com/menu']);
  const fromHistory = plan('读一下那个链接', { messages: [{ role: 'user', content: '看 https://example.com/post' }] });
  assert.deepEqual(fromHistory.urls, ['https://example.com/post']);
  assert.equal(actionEvidence().ok, true);
});

test('date-only follow-up retains a public lookup goal and explicit cancellation stops it', () => {
  const history = [{ role: 'user', content: '查一下墨尔本到悉尼的机票' }, { role: 'assistant', content: '哪一天？' }];
  for (const content of ['10月31号', '2026-10-31', '下周三']) {
    assert.equal(publicLookupRequest(content, history), true);
  }
  assert.equal(publicLookupRequest('不用查了，帮我写首诗', history), false);
});
