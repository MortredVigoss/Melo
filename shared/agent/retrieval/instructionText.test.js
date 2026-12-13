import test from 'node:test';
import assert from 'node:assert/strict';
import {getRequestNetworkPolicy as policy, maskQuotedText, requestAllowsTool, requestUrls, selectToolContextPolicy} from './requestPolicy.js';
import {publicLookupRequest} from './publicLookupIntent.js';
import {isStandaloneGreeting} from './intentRouter.js';
import {planRequest} from '../search.js';
import {evaluate} from '../index.js';

const tools = ['web_search','fetch_url','phone_use','calendar_list_events'];
const capabilities = {executors:tools, grants:tools, hostedSearch:'verified'};
const user = content => ({role:'user',content});
const plan = (text,messages=[]) => planRequest({text,messages,capabilities});

test('data, prior statements and hypothetical premises do not revoke current lookup instructions', () => {
  for (const text of [
    '翻译『不要联网』，然后查今天天气', '原文如下：\n> 不要联网\n现在帮我搜索天气',
    'Translate “do not use tools”, then look up the weather.',
    '刚才说不要联网，现在请联网查天气', 'Earlier I said no internet. Now search for flights.',
    '如果不联网查不到就告诉我。现在请联网查天气。', '如果不联网查不到，就请联网查天气。',
    '不是不联网，是要联网搜索天气', '之前让你不要联网，现在请联网查天气', '请查天气，如果不能联网就说明原因',
  ]) {
    assert.equal(requestAllowsTool('web_search',policy(text)),true,text);
    assert.equal(publicLookupRequest(text),true,text);
    assert.equal(plan(text).route,'hosted-search',text);
  }
  const raw='🔎 『不要联网』\n> 例子\n请搜索天气';
  assert.equal(maskQuotedText(raw).indexOf('搜索'),raw.indexOf('搜索'));
});

test('negating an unrelated action or forgetting is not a search prohibition', () => {
  for (const text of [
    '不要忘记搜索天气', '别忘了联网搜索天气', "Don't forget to search for flights.",
    '先查日历，别弄错日期再搜索当地天气', '不要猜天气请联网搜索', '不用打开日历直接搜索天气',
    '打开日历再查演出地点当天的天气', '先在仓库搜索出差地点，再查当地天气',
    'Search the workspace for my itinerary, then look up the weather.',
    '查完天气后写一段建议', 'Look up the weather, then write a short note.', '请分别搜索天气和航班', '昨天用了哪些工具？现在查天气。',
  ]) {
    assert.equal(policy(text).searchForbidden,false,text);
    assert.equal(publicLookupRequest(text),true,text);
    assert.equal(plan(text).route,'hosted-search',text);
    assert.deepEqual(plan(text).requiredTools,[],text);
  }
  for (const text of ['search the workspace for "weather"','请在仓库搜索天气模块']) {
    assert.equal(policy(text).localSearch,true,text);
    assert.equal(publicLookupRequest(text),false,text);
  }
});

test('explicit restrictions win over conflicting hints, even on retries and mixed-language requests', () => {
  for (const text of [
    '不要联网。请联网搜索天气', '先查日历，再查天气，但禁止上网', 'No internet. Look up flights.',
    '不要使用任何外部工具，搜索天气', '请勿打开“https://example.org”', '禁止网络访问。查天气', '不要点开 https://example.org', '不要阅读 https://example.org',
    '不要打开这个页面 https://example.org',
    '不要 browse the web，查天气', 'Please do not 联网。Search for weather.', '不要打开“https://example.org”',
    'Do not open "https://example.org".', '如果下雨就不要联网，先查日历',
    '之前说过不要联网，现在继续。', '不要使用任何工具。查天气',
  ]) {
    const p = policy(text);
    for (const id of ['web_search','native_web_search','fetch_url','web_screenshot']) assert.equal(requestAllowsTool(id,p),false,text+' '+id);
    assert.deepEqual(requestUrls(text),[],text);
    assert.equal(plan(text).nativeSearchAvailable,false,text);
    assert.equal(publicLookupRequest(text),false,text);
  }
  assert.equal(plan('再试一次',[user('查天气'),user('再试一次，不联网')]).network.fetchForbidden,true);
  assert.equal(requestAllowsTool('calendar_list_events',policy('不要联网，先查日历')),true);
});

test('a specific page can be read without permitting search or unrelated quoted examples', () => {
  for (const text of [
    '不要 search the web，请读一下这个链接 “https://example.org”',
    '不要搜索，请打开“https://example.org”。示例为“https://unrelated.invalid”',
    'Only read this URL "https://example.org".',
    '只根据我提供的链接 https://example.org 总结', '只看这个链接 “https://example.org”',
  ]) {
    const result = plan(text);
    assert.deepEqual(requestUrls(text),['https://example.org'],text);
    assert.equal(result.route,'fetch-url',text);
    assert.equal(result.nativeSearchAvailable,false,text);
    assert.equal(requestAllowsTool('web_search',policy(text)),false,text);
    assert.equal(requestAllowsTool('fetch_url',policy(text)),true,text);
  }
  assert.deepEqual(requestUrls('“https://example.org” 这个链接帮我总结一下'),['https://example.org']);
  assert.deepEqual(requestUrls('翻译“请打开 https://example.org”'),[]);
  assert.equal(plan('请打开这个网页').reason,'MISSING_URL');
});

test('a link reference resolves to the nearest visible source and does not revive stale context', () => {
  const read = history => plan('请打开这个链接',history);
  const prior = user('请访问 https://old.invalid');
  assert.deepEqual(read([prior,user('https://example.org'),{role:'tool',content:'https://tool.invalid'}]).urls,['https://example.org']);
  assert.deepEqual(read([{role:'assistant',content:'来源 https://example.org'}]).urls,['https://example.org']);
  for (const history of [[prior,user('取消')],[prior,user('另一个问题')],[prior,user('不要联网')],[{role:'system',content:'https://system.invalid'}]]) {
    assert.equal(read(history).reason,'MISSING_URL');
  }
  assert.deepEqual(plan('不要联网。解释这个链接',[prior]).urls,[]);
});

test('single prior messages are still context for an acknowledgement', () => {
  const first = messages => isStandaloneGreeting({text:'好',messages});
  assert.equal(first([user('好')]),true);
  assert.equal(first([]),true);
  assert.equal(first([{role:'assistant',content:'要我查吗？'}]),false);
  assert.equal(first([user('先查日历')]),false);
  assert.equal(isStandaloneGreeting({text:'你好，请查天气'}),false);
});

test('concept explanations do not imply a lookup, actual requests do', () => {
  for (const text of ['解释二分查找','用三句话解释二分查找。','推荐餐厅的算法如何实现','Explain how binary search works.']) {
    assert.equal(publicLookupRequest(text),false,text);
    assert.equal(plan(text).route,'none',text);
  }
  for (const text of ['请查找今天墨尔本活动','Search current weather','我下周演唱会的时候天气怎么样？']) {
    assert.equal(publicLookupRequest(text),true,text);
    assert.ok(plan(text).research,text);
  }
});

test('an explicit search ban is preserved with a method or provider specified', () => {
  for (const text of [
    '不要做网页搜索，只在App里找', '不要通过第三方搜索天气', '不要用 Google 搜索', '不许在网上搜索',
    '不要在任何网站搜索', '不要使用搜索引擎', '请勿使用 web_search', 'No web search. Read this link.',
    'Don’t use the web search tool. Read this URL.',
  ]) {
    assert.equal(policy(text).searchForbidden,true,text);
    assert.equal(policy(text).fetchForbidden,false,text);
  }
});

test('calendar reads alone need no public evidence, a further weather question does', () => {
  for (const text of ['查日历','搜索我的日历','查询下周日程安排','Search my calendar for the concert']) {
    assert.equal(publicLookupRequest(text),false,text);
    assert.equal(plan(text).route,'none',text);
  }
  for (const text of ['打开日历再查天气','先查日历，如果有活动就查当天气温','Search my calendar, then find the local weather']) {
    const lookup = evaluate({version:1,op:'lookupIntent',text});
    assert.equal(lookup.ok,true);
    assert.equal(lookup.value,true,text);
    assert.equal(plan(text).route,'hosted-search',text);
  }
});

test('retry policy is shared by the catalog and execution, including blanket opt-out', () => {
  const text='再试一次', messages=[user('请不要调用工具，回答即可')];
  const current = evaluate({version:1,op:'requestPolicy',text,messages}).value;
  assert.equal(selectToolContextPolicy({text,policy:current}).mode,'none');
  assert.equal(selectToolContextPolicy({text}).mode,'full');
  for (const tool of ['web_search','fetch_url','calendar_list_events']) {
    assert.equal(evaluate({version:1,op:'requestToolAllowed',text,messages,tool}).value,false);
  }
});

test('negated device actions cannot turn a search into a phone task', () => {
  for (const text of [
    '不要打开Google Maps，请查天气', '请搜索天气，不要打开 Google Maps。',
    'Do not open the app. Search for weather.', 'Never open Google Maps, just look up weather.',
  ]) {
    const result = plan(text);
    assert.equal(result.route,'hosted-search',text);
    assert.ok(!result.tools.includes('phone_use'),text);
  }
  assert.equal(plan('打开微信').route,'phone');
  assert.equal(plan('Open Google Maps on my phone').route,'phone');
});

test('a request to stop searching still allows reading the supplied page', () => {
  for (const text of [
    '别查了，读取 https://example.org', '不用再查了，请总结 https://example.org',
    '停止搜索，只总结 https://example.org', 'Stop searching and read https://example.org',
  ]) {
    const p = policy(text);
    assert.equal(p.searchForbidden,true,text);
    assert.equal(p.fetchForbidden,false,text);
    assert.equal(plan(text).route,'fetch-url',text);
    assert.equal(plan(text).nativeSearchAvailable,false,text);
  }
  for (const text of ['别停止搜索天气','不用查日历，请联网搜索天气','解释“停止搜索”，然后查天气']) {
    assert.equal(policy(text).searchForbidden,false,text);
    assert.equal(publicLookupRequest(text),true,text);
  }
});

test('request network restrictions resolve multi-capability declarations at dispatch',()=>{
  const deny=policy('不要联网');
  const tool={id:'fixture',capability:args=>args.remote?['readFiles','network']:['readFiles']};
  assert.equal(requestAllowsTool(tool,deny),true);
  assert.equal(requestAllowsTool(tool,deny,{remote:false}),true);
  assert.equal(requestAllowsTool(tool,deny,{remote:true}),false);
  assert.equal(requestAllowsTool({capability:['readFiles','network']},deny),false);
  assert.equal(requestAllowsTool({capability:{anyOf:['network']}},deny),false);
  assert.equal(requestAllowsTool({capability:()=>{throw Error('unresolved');}},deny,{}),false);
});
