import test from 'node:test';
import assert from 'node:assert/strict';
import { planRequest } from '../search.js';
import { requestAllowsTool } from '../retrieval/requestPolicy.js';
import { connectorTraits, POST_READER_TOOLS } from '../media/connectorTraits.js';

const all = ['web_search', 'fetch_url', 'phone_use'];
const http = { search: { backend: 'http', endpoint: 'https://search.invalid' } };
const plan = (text, { names = all, capabilities = {}, config = http, messages, interpretation } = {}) => planRequest({ text, messages, config, capabilities: { executors: names, grants: names, ...capabilities }, interpretation });

test('a plan says what this host can do, whatever the words of the message are', () => {
  const texts = ['latest news today', 'Ist die Bäckerei am Hafen gerade geöffnet', '打开心扉是什么意思', '为什么澳洲没有核电站', '这个链接是什么意思', 'do not go online'];
  for (const text of texts) assert.deepEqual(plan(text), plan('1+1'), text);
  assert.deepEqual([plan('x').backend, plan('x').availableTools], ['http', ['fetch_url', 'web_search', 'phone_use']]);
  assert.doesNotMatch(plan('小红书上有什么推荐').instructions, /xiaohongshu|douyin|\.com/i);
});

test('availability stays a fact about the host', () => {
  assert.equal(plan('x', { names: ['fetch_url'] }).reason, 'SEARCH_NOT_GRANTED');
  assert.equal(plan('x', { config: {} }).reason, 'SEARCH_UNAVAILABLE'); assert.match(plan('x', { config: {} }).instructions, /could not look them up/);
  assert.equal(plan('x', { config: { search: { backend: 'http', endpoint: 'invalid' } } }).availableTools.includes('web_search'), false);
  const hosted = plan('x', { capabilities: { hostedSearch: 'verified' }, config: {} });
  assert.deepEqual([hosted.backend, hosted.nativeSearchAvailable], ['hosted', true]);
  assert.equal(plan('x', { capabilities: { browserSearch: true }, config: { search: { browserFallback: true } } }).backend, 'browser');
  assert.deepEqual([plan('x', { names: ['web_search'] }).availableTools, plan('x', { names: ['phone_action'] }).availableTools], [['web_search'], ['phone_action']]);
});

test('addresses of the conversation are known to the page tool, the newest first', () => {
  const messages = [{ role: 'user', content: 'see https://example.com/a' }, { role: 'assistant', content: 'or https://example.com/b' }, { role: 'tool', content: 'https://example.com/tool' }];
  assert.deepEqual(plan('and https://example.com/c', { messages }).urls, ['https://example.com/c', 'https://example.com/b', 'https://example.com/a']);
});

test('shipped connectors are described once and keep every restriction', () => {
  assert.equal(connectorTraits('mcp:other:search_x'), null); assert.equal(connectorTraits('web_search'), null); assert.equal(connectorTraits('mcp:constructor:x'), null);
  assert.ok(POST_READER_TOOLS.length > 5);
  for (const id of POST_READER_TOOLS) {
    const traits = connectorTraits(id);
    assert.equal(requestAllowsTool(id, { fetchForbidden: true }), false, id);
    assert.equal(requestAllowsTool(id, { searchForbidden: true }), !traits.discovery, id);
    assert.equal(requestAllowsTool(id, { localToolsForbidden: true }), true, id);
  }
});
