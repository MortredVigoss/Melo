import test from 'node:test';
import assert from 'node:assert/strict';
import { mediaAppLink, mediaHandoffAction, MEDIA_HANDOFF_SKILL } from './appLinks.js';
import { getRequestNetworkPolicy } from '../retrieval/requestPolicy.js';
import { evaluate } from '../index.js';
import { startTurn, advanceTurn } from '../turn.js';
const bili = 'https://www.bilibili.com/video/BV13U4y1s7zE/';
test('portable media links bind concrete content to the correct app', () => {
  for (const url of [bili, 'https://m.bilibili.com/video/BV13U4y1s7zE?spm_id_from=tracking', 'https://BILIBILI.COM:443/video/BV13U4y1s7zE/#ignored']) {
    assert.deepEqual(mediaAppLink(url), { ok: true, provider: 'bilibili', packageName: 'tv.danmaku.bili', contentId: 'BV13U4y1s7zE', part: 1, url: bili });
  }
  assert.equal(mediaAppLink(bili + '?p=2&tracking=x').url, bili + '?p=2');
  assert.equal(mediaAppLink('https://www.bilibili.com/video/av123456/').packageName, 'tv.danmaku.bili');
  for (const url of ['https://youtu.be/Abc_deF-123', 'https://m.youtube.com/watch?v=Abc_deF-123&list=old', 'https://youtube.com/shorts/Abc_deF-123', 'https://www.youtube.com/live/Abc_deF-123']) {
    assert.equal(mediaAppLink(url).url, 'https://www.youtube.com/watch?v=Abc_deF-123');
    assert.equal(mediaAppLink(url).packageName, 'com.google.android.youtube');
  }
  for (const url of ['https://www.douyin.com/video/1234567890123456789', 'https://www.iesdouyin.com/share/video/1234567890123456789/?tracking=x']) {
    assert.equal(mediaAppLink(url).url, 'https://www.douyin.com/video/1234567890123456789');
    assert.equal(mediaAppLink(url).packageName, 'com.ss.android.ugc.aweme');
  }
});
test('media links reject host impersonation, schemes, search pages and ambiguous identities', () => {
  for (const url of [null, {}, 'http://www.bilibili.com/video/BV13U4y1s7zE/', 'intent://video', 'bilibili://video/1', bili.replace('www.bilibili.com', 'bilibili.com.evil.example'), bili.replace('www.bilibili.com', 'user@www.bilibili.com'), bili.replace('www.bilibili.com', 'www.bilibili.com:444'), bili.replace('/video/', '/search/'), bili + '?p=0', bili + '?p=2&p=3', bili + '?p=%ZZ', 'https://youtu.be/tooShort', 'https://youtube.com/results?search_query=foo', 'https://youtube.com/watch?v=Abc_deF-123&v=Another1234', 'https://b23.tv/short', 'https://v.douyin.com/short', 'https://www.douyin.com/search/foo', bili + '\\evil', bili + '\n', 'x'.repeat(2049)]) assert.equal(mediaAppLink(url).ok, false, String(url));
});
test('handoff requires this content and this part in user or retrieved sources', () => {
  assert.equal(mediaAppLink(bili, { requireSource: true, sources: [] }).code, 'MEDIA_SOURCE_UNVERIFIED');
  assert.equal(mediaAppLink(bili, { requireSource: true, sources: [bili + '?tracking=x'] }).ok, true);
  assert.equal(mediaAppLink(bili + '?p=2', { requireSource: true, sources: [bili] }).ok, false);
  assert.equal(mediaAppLink(bili, { requireSource: true, sources: ['https://www.bilibili.com/video/BV1ZT4y1Y7Em/'] }).ok, false);
});
test('the shared Core exports media policy and open_link without a second loop', () => {
  const resolved = evaluate({ version: 1, op: 'mediaLink', url: bili });
  assert.equal(resolved.ok, true); assert.equal(resolved.value.packageName, 'tv.danmaku.bili');
  const catalog = evaluate({ version: 1, op: 'catalog', names: ['phone_action'] }).value;
  assert.ok(catalog[0].parameters.properties.action.enum.includes('open_link'));
  assert.equal(catalog[0].parameters.properties.url.maxLength, 2048);
  assert.equal(evaluate({ version: 1, op: 'validateTool', name: 'phone_action', arguments: { action: 'open_link', url: bili } }).ok, true);
  const policy = evaluate({ version: 1, op: 'phonePolicy' }).value;
  // 2026-11-14: the lookup comes first either way; a lead that routes holds no web tool and assigns it with route_task.
  assert.ok(policy.includes(MEDIA_HANDOFF_SKILL.id)); assert.ok(policy.includes('first resolve the real video URL')); assert.ok(policy.includes('web_search/fetch_url')); assert.ok(policy.includes('route_task'));
});
test('a successful content handoff resolves prior device errors in the common loop', () => {
  let state = startTurn({ runId: 'media', turnId: 'chat', allowedTools: ['phone_action'], now: 0 });
  const observe = (action, ok, progressKey, now) => {
    state = advanceTurn(state, { type: 'device-observation', runId: 'media', turnId: 'chat', action, ok, progressKey }, now);
  };
  observe('tap', false, 'failed-target', 1);
  assert.equal(state.deviceProgress.unresolvedErrors, 1);
  observe('open_link', true, 'verified-content-screen', 2);
  assert.equal(state.deviceProgress.unresolvedErrors, 0); assert.equal(state.status, 'running');
});
test('App-scoped search restrictions keep Web Search while global restrictions stay authoritative', () => {
  for (const text of ['先在网页搜索 B站视频，不要在 App 内搜索', '不要在应用里搜索，先网上找好链接', '不要直接打开 App 进行搜索', '不要用手机屏幕搜索', "Find a YouTube video on the web. Do not search inside the app.", "Find a video. Don't use YouTube app to search."]) {
    const policy = getRequestNetworkPolicy(text);
    assert.equal(policy.appSearchForbidden, true, text); assert.equal(policy.searchForbidden, false, text);
  }
  for (const text of ['不要搜索，直接回答', '不要做网页搜索，只在App里找', '不要在App内搜索，也不要联网搜索', "Do not search the web; do not search inside the app."]) assert.equal(getRequestNetworkPolicy(text).searchForbidden, true, text);
});
test('a scoped media request cannot use App search or screen fallback before or after handoff', () => {
  const goal = '在网页搜索 B站视频，之后打开，不要在 App 内搜索';
  for (const action of ['open_app', 'list_apps', 'type_text', 'submit_input', 'observe', 'workflow', 'tap']) assert.equal(mediaHandoffAction({ goal, arguments: { action } }).code, 'MEDIA_LINK_REQUIRED', action);
  for (const action of ['observe', 'tap', 'wait', 'finish']) assert.equal(mediaHandoffAction({ goal, arguments: { action }, opened: true }).ok, true);
  for (const action of ['open_app', 'type_text', 'submit_input', 'workflow', 'home', 'back']) assert.equal(mediaHandoffAction({ goal, arguments: { action }, opened: true }).ok, false);
  assert.equal(mediaHandoffAction({ goal, arguments: { action: 'open_link', url: bili }, sources: [bili] }).ok, true);
  assert.equal(mediaHandoffAction({ goal: '打开设置，不要在App里搜索', arguments: { action: 'open_app' } }).ok, true);
});
test('the actual Android planning catalog retains web_search under an App search ban', () => {
  const names = ['web_search', 'fetch_url', 'phone_action'];
  const request = { text: '先在网页上搜索 B站视频，再打开；不要在 App 内搜索', config: { search: { backend: 'http', endpoint: 'https://search.example/api' } }, capabilities: { executors: names, grants: names } };
  const plan = evaluate({ version: 1, op: 'plan', request });
  assert.equal(plan.ok, true); assert.ok(plan.value.availableTools.includes('web_search')); assert.ok(plan.value.availableTools.includes('phone_action'));
  const forbidden = evaluate({ version: 1, op: 'plan', request: { ...request, text: '不要联网搜索，只回答已有信息' } });
  assert.equal(forbidden.value.availableTools.includes('web_search'), false);
});
