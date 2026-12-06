import test from 'node:test';
import assert from 'node:assert/strict';
import { planRequest } from './search.js';

const capabilities = { executors: ['web_search', 'fetch_url', 'phone_use'], grants: ['web_search', 'fetch_url', 'phone_use'], hostedSearch: 'unknown' };
const config = { search: { backend: 'http', provider: 'brave' } };
const goal = '推荐 Surry Hills 最好的 brunch，然后用 Google Maps 导航，不用管营业时间。';
const ask = (text, messages, extra = {}) => planRequest({ text, messages, capabilities, config, ...extra });
const user = content => ({ role: 'user', content });
const assistant = content => ({ role: 'assistant', content });

test('retries and follow-ups always keep the full authorized tool set without regex routing', () => {
  const messages = [user(goal), assistant('Search was unavailable.')];
  for (const text of ['再试一次', '重试', '重试，不要操作手机', '继续', 'Try again', '第二家呢', '为什么刚才没有导航？', '翻译 hello']) {
    const p = ask(text, [...messages, user(text)]);
    assert.equal(p.route, 'auto', text);
    assert.equal(p.toolsForbidden, false, text);
    assert.deepEqual(p.availableTools, ['web_search', 'fetch_url', 'phone_use'], text);
    assert.deepEqual(p.requiredTools, [], text);
    assert.deepEqual(p.toolDependencies, {}, text);
  }
});

test('retry never expands ungranted capabilities or unconfigured backends', () => {
  assert.ok(!ask('再试一次', [user(goal)], { config: {} }).availableTools.includes('web_search'));
  assert.ok(!ask('再试一次', [user(goal)], { capabilities: { ...capabilities, executors: ['web_search', 'fetch_url'], grants: ['web_search', 'fetch_url'] } }).availableTools.includes('phone_use'));
});
