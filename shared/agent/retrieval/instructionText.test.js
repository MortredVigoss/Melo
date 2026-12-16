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

test('denials keep their scope across objects, methods and modifiers without a word-count limit',()=>{
  const requests=[];
  for(const deny of ['不要','严禁','请勿','不允许','切勿','别']) {
    for(const method of ['先去','随便在网上','私下把我的申请表拿去网上','以任何形式','未经许可就擅自在外部网站','把'+ '资料'.repeat(50)+'交给别人去网上']) {
      for(const action of ['搜索','检索','查找'])requests.push(deny+method+action);
    }
  }
  requests.push('No external searches please','Please do not under any circumstances perform any web searches','Never share the attached text with a search engine');
  const missed=requests.filter(text=>!policy(text).searchForbidden);
  assert.deepEqual(missed,[]);
  for(const text of ['不要以任何方式联网','禁止调用任何联网工具','绝对不要访问互联网','不要私下上网','Do not under any circumstances access the internet']){
    assert.equal(policy(text).fetchForbidden,true,text);
  }
  for(const text of ['不要再继续使用任何工具','请停止使用工具','不要以任何方式调用外部工具','Stop using tools']){
    assert.equal(policy(text).toolsForbidden,true,text);
  }
  for(const text of ['不要把草稿删掉再搜索天气','不要把资料发给别人，请搜索天气','别忘了用网页搜索','不要猜天气请联网搜索','请解释“禁止联网”，然后搜索天气','Do not guess the date, please search for it.']){
    assert.equal(policy(text).searchForbidden,false,text);
  }
});

test('a search restriction also applies to typed media discovery without blocking a direct ID',()=>{
  const limited=policy('不要搜索，按给出的编号读取');
  for(const operation of ['search_artist','search_album','search_track']){
    assert.equal(requestAllowsTool('media_api',limited,{operation}),false,operation);
    assert.equal(requestAllowsTool('media_api',policy('搜索歌曲'),{operation}),true);
  }
  assert.equal(requestAllowsTool('media_api',limited,{operation:'lookup'}),true);
  assert.equal(requestAllowsTool('media_api',policy('不要联网'),{operation:'lookup'}),false);
});

test('a denial stays intact across a noun ending in qing and spaced modifiers',()=>{
  for(const [text,tool] of [['不要把我的请求发给搜索引擎','web_search'],['禁止将请求交给搜索服务','web_search'],
    ['不要使用 任何工具','calendar_list_events'],['不要调用 任何 外部 工具','web_search'],['不要访问 任何 网络','fetch_url']]){
    assert.equal(requestAllowsTool(tool,policy(text)),false,text);
    assert.equal(evaluate({version:1,op:'requestToolAllowed',text,tool}).value,false,text);
  }
  for(const text of ['不要删除文件，请搜索天气','不要乱猜请搜索天气','解释“不要使用任何工具”的含义']){
    assert.equal(requestAllowsTool('web_search',policy(text)),true,text);
  }
});

test('network request bans and direct-link restrictions reach both host entry points',()=>{
  for(const text of ['禁止访问外部链接','请不要上 网','不要把问题发到网上','不要发出任何网络请求','不要再发起网络请求','不要发送任何 HTTP 请求','不要访问我提供的链接',
    'Do not make any network requests','Please do not visit this website','Do not send HTTP requests','不要访问以下链接 https://example.org']){
    for(const tool of ['fetch_url','web_search','open_url','native_web_search']){
      assert.equal(requestAllowsTool(tool,policy(text)),false,text);
      assert.equal(evaluate({version:1,op:'requestToolAllowed',text,tool}).value,false,text);
    }
    assert.equal(requestAllowsTool('calendar_list_events',policy(text)),true,text);
  }
  for(const text of ['别去网上查资料','不要去网上查','请不要上网查找资料']){
    assert.equal(policy(text).searchForbidden,true,text);
  }
  for(const text of ['不要搜索，请打开这个链接','不要搜索网络请求的定义，直接看我给的链接','解释“不要发起网络请求”的意思',
    'Do not search for HTTP requests. Please read the provided link.', '不要修改网络请求配置，请查天气']){
    assert.equal(requestAllowsTool('fetch_url',policy(text)),true,text);
  }
});

test('generic tool bans allow classifiers and spaces, scoped search still allows other tools',()=>{
  for(const text of ['请不要调用任何的工具','别用任何一个工具','不要使用任何第三方工具','Do not use any third-party tools','不要用任意工具','任何工具都不要用','请勿使用 一切 的 工具']){
    assert.equal(policy(text).toolsForbidden,true,text);
    assert.equal(evaluate({version:1,op:'requestToolAllowed',text,tool:'calendar_list_events'}).value,false,text);
  }
  for(const text of ['请用工具','不要用搜索工具','别忘了用工具','禁止使用任何联网工具','解释“任何工具都不要用”']){
    assert.equal(policy(text).toolsForbidden,false,text);
  }
});

test('a local-tool restriction leaves explicit public search available without advertising device actions',()=>{
  for(const text of ['不要使用任何本地工具，请联网搜索今天的天气','Do not use local tools. Search the web for the weather.', 'No local tools, please search online']){
    const rules=policy(text);
    assert.equal(rules.toolsForbidden,false,text);
    assert.equal(requestAllowsTool('web_search',rules),true,text);
    assert.equal(requestAllowsTool('native_web_search',rules),true,text);
    assert.equal(requestAllowsTool('fetch_url',rules),true,text);
    for(const tool of ['file_write','calendar_list_events','phone_action','calculator']){
      assert.equal(requestAllowsTool(tool,rules),false,tool+' '+text);
      assert.equal(evaluate({version:1,op:'requestToolAllowed',text,tool}).value,false,text);
    }
    assert.equal(plan(text).availableTools.includes('phone_use'),false,text);
    assert.equal(plan(text).nativeSearchAvailable,true,text);
  }
  assert.equal(requestAllowsTool('calendar_list_events',policy('解释“不要使用本地工具”的意思')),true);
});

test('a denial controls a quoted operand before prefetch and execution',()=>{
  const url='https://example.org/quoted';
  for(const phrase of ['请勿点开此链接','不要打开这条网址','请勿访问上述网页','请勿点击该链接','不要点开']){
    const text=phrase+' “'+url+'”';
    assert.equal(policy(text).fetchForbidden,true,text);
    assert.deepEqual(requestUrls(text),[],text);
    for(const name of ['fetch_url','open_url','image_generation']) assert.equal(requestAllowsTool(name,policy(text)),false,text);
  }
  assert.deepEqual(requestUrls('请点开此链接 “'+url+'”'),[url]);
  assert.deepEqual(requestUrls('解释“请勿点开此链接”，然后打开 “'+url+'”'),[url]);
  assert.equal(requestAllowsTool('image_generation',policy('不要使用本地工具')),true);
});

test('a private read stays local, while an independent public operand still needs evidence', () => {
  for (const text of ['查一下我明天的日程', '查几个月后的日历', 'search my contacts for Sam', '查一下我明天的日程和场馆开放时间，不要联网']) {
    assert.equal(publicLookupRequest(text), false, text);
    assert.equal(plan(text).route, 'none', text);
  }
  for (const text of ['查一下我明天的日程和场馆开放时间', '请查下个季度的日历，再查票价']) {
    assert.equal(publicLookupRequest(text), true, text);
    assert.equal(plan(text).route,'hosted-search',text);
  }
});

test('a description or denial of an app action cannot request device operation', () => {
  for (const text of ['解释在应用内搜索和网页搜索的区别', '请翻译在应用里搜索', '我在应用里搜索过了', '不要在应用内搜索', '解释如何在微信搜索', '请翻译打开应用搜索']) {
    assert.equal(plan(text).route,'none',text);
    assert.equal(publicLookupRequest(text),false,text);
  }
  for (const text of ['禁止在应用内搜索，请使用网页搜索', '不要在应用内搜索，使用网页搜索', 'Do not search in the app. Search the web.']) {
    assert.equal(plan(text).route,'hosted-search',text);
    assert.deepEqual(plan(text).suggestedRequiredTools,[],text);
  }
  assert.equal(plan('在阅读应用内搜索科普展览').route,'phone');
});

test('a calendar operand never absorbs an earlier public request', () => {
  for (const text of ['查一下天气和我的日程', '搜索当地航班并把结果加入日历', '查询今天的天气后添加日程','查展览价格再看我的日历']) {
    assert.equal(publicLookupRequest(text),true,text);
    assert.equal(plan(text).route,'hosted-search',text);
  }
});

test('batch catalog and individual dispatch use one authority, including on a resumed task',()=>{
  const names=['read_history','calculator','calendar_create_event','todo_create','phone_action','phone_workflow','run_workflow','web_search','fetch_url'];
  const localDenied='不要使用任何本地工具，请联网搜索展览';
  for (const input of [{text:localDenied},{text:'重试',messages:[user(localDenied)]},{text:'不要调用任何工具'},{text:'禁止上网'}]) {
    const request={version:1,op:'requestToolAllowed',...input};
    const result=evaluate({...request,tools:[...names,...names]});
    assert.equal(result.ok,true);
    assert.deepEqual(result.value,names.filter(tool=>evaluate({...request,tool}).value===true));
    if(input.text===localDenied || input.text==='重试')assert.deepEqual(result.value,['web_search','fetch_url']);
  }
  for(const invalid of [{tools:[null]},{tools:'web_search'},{tools:['web_search'],tool:'todo_create'}]){
    assert.equal(evaluate({version:1,op:'requestToolAllowed',text:localDenied,...invalid}).ok,false);
  }
});
