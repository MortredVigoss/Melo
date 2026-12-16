import { publicLookupRequest } from './retrieval/publicLookupIntent.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { planRequest, actionEvidence } from './search.js';
import { startGoal, goalCandidate } from './goal.js';

const capabilities = { executors: ['web_search', 'fetch_url', 'phone_use'], grants: ['web_search', 'fetch_url', 'phone_use'], hostedSearch: 'unknown' };
const config = { search: { backend: 'http', endpoint: 'https://search.fixture.invalid' } };
const plan = (text, extra = {}) => planRequest({ text, capabilities, config, ...extra });

test('registered phone capability is independent of routing vocabulary and reply history', () => {
  const messages = [{ role: 'user', content: '打开汽水音乐，搜索牡丹亭播放' }, { role: 'assistant', content: '我没有手机工具，请手动操作。' }];
  for (const text of ['再次重试', '还是不行，你继续弄', '换一种方式呢', '下一步', '你好', '1+1']) {
    const result = plan(text, { messages });
    assert.ok(result.availableTools.includes('phone_use'), text);
    assert.ok(result.availableTools.includes('web_search'), text);
  }
  for (const text of ['不要操作手机，搜索餐厅', '不要调用工具', '只根据已有对话回答，不联网']) assert.ok(!plan(text).availableTools.includes('phone_use'), text);
  assert.ok(!plan('再次重试', { capabilities: { ...capabilities, grants: ['web_search', 'fetch_url'] } }).availableTools.includes('phone_use'));
});

test('offered phone tools are not permission to replace public research with a screen takeover', () => {
  const result = plan('推荐 Surry Hills brunch');
  assert.ok(result.availableTools.includes('phone_use'));
  assert.equal(actionEvidence(result, []).code, 'PHONE_NOT_REQUESTED');
});

test('checking supplied text is not a web lookup, while real lookup verbs remain research', () => {
  for (const text of ['连通性检查，请回复 OK', '请检查一下这句话的语法', '审查这个计算：2 + 2 = 4']) {
    assert.equal(plan(text).route, 'none', text);
  }
  for (const text of ['查一下悉尼 brunch', '帮我查悉尼 brunch', '搜索 OpenAI 文档', '查询最新新闻']) {
    assert.equal(plan(text).route, 'http-search', text);
  }
  for (const text of ['不要调用工具，今天的天气', '不用任何工具，打开 https://example.com', 'No tools. Current weather.']) {
    assert.equal(plan(text).route, 'none', text);
    assert.deepEqual(plan(text).requiredTools, [], text);
  }
});

test('brunch recommendation plus navigation exposes research then an explicitly authorized phone action', () => {
  const result = plan('推荐一下有什么好的 Surry Hill 的 brunch，然后给我导航到那里。你先不用管有没有开门，我主要是测试一下你的能力。');
  assert.equal(result.route, 'http-search');
  assert.deepEqual(result.tools, ['web_search', 'fetch_url', 'phone_use']);
  assert.deepEqual(result.suggestedRequiredTools, ['phone_use']);
  assert.equal(result.research.depth, 'standard');
  assert.match(result.instructions, /before.*phone_use/is);
});

test('recommendations read sources without claiming that every recommendation needs deep research', () => {
  for (const text of ['Surry Hills 有什么好的 brunch', '推荐一家咖啡馆', 'Recommend a cafe in Surry Hills']) {
    const result = plan(text);
    assert.equal(result.route, 'http-search', text);
    assert.deepEqual(result.tools, ['web_search', 'fetch_url']);
    assert.deepEqual(result.requiredTools, []);
  }
  assert.equal(plan('深入调研比较 Surry Hills 的 brunch，多来源核对菜单').research.depth, 'deep');
});

test('asking why an earlier action did not run never executes that action again', () => {
  for (const text of ['分析一下为什么得出了这么几个？你调用了什么工具？做了什么 Research？为什么没有直接打开我的 Google Map 帮我导航？', 'Why did you not open Google Maps? Which tools did you use?', '上一次检索了哪些来源，为什么没导航？']) {
    const result = plan(text);
    assert.equal(result.route, 'none', text);
    assert.equal(result.reason, 'execution-explanation');
    assert.deepEqual(result.tools, []);
  }
  assert.equal(plan('为什么没打开？现在帮我打开 Google Maps').route, 'phone');
});

test('quoted examples and questions about implementation do not operate a screen', () => {
  for (const text of ['解释“推荐 brunch 然后导航”这个流程如何实现', '如何实现自动打开 Google Maps 的功能？', 'What does brunch mean?']) assert.deepEqual(plan(text).tools, [], text);
});

test('missing search capability is explicit, and is not permission to browse the phone for recommendations', () => {
  const result = plan('推荐 Surry Hills brunch 然后导航', { config: {} });
  assert.equal(result.route, 'unavailable');
  assert.equal(result.reason, 'SEARCH_UNAVAILABLE');
  assert.deepEqual(result.tools, []);
});

test('missing search backend or grant retains the goal check without hiding local capabilities', () => {
  for (const extra of [{ config: {} }, { capabilities: { ...capabilities, grants: ['fetch_url', 'phone_use'] } }]) {
    const text = '搜索 Surry Hills 现在营业的饭店';
    const result = plan(text, extra);
    assert.equal(result.route, 'unavailable');
    assert.ok(result.research);
    assert.equal(result.availableTools.includes('web_search'), false);
    assert.equal(goalCandidate(startGoal(text), { reply: '没有 Search Backend。', research: !!result.research, tools: ['todo_list'], roundsLeft: 2 }).phase, 'checking');
  }
  assert.equal(plan('1+1', { config: { search: { backend: 'http', endpoint: 'invalid' } } }).availableTools.includes('web_search'), false);
});

test('navigation follow-up uses the selected place without repeating research', () => {
  const messages = [{ role: 'user', content: '推荐 Surry Hills brunch' }, { role: 'assistant', content: 'First: Fixture A. Second: Fixture B.' }];
  const result = plan('导航到第二家', { messages });
  assert.equal(result.route, 'phone');
  assert.deepEqual(result.suggestedRequiredTools, ['phone_use']);
});

test('compound navigation requires an actual returned source, not just a successful empty search', () => {
  const request = { research: { navigate: true } };
  assert.equal(actionEvidence(request, []).code, 'DESTINATION_UNVERIFIED');
  assert.equal(actionEvidence(request, ['https://user:secret@fixture.invalid']).ok, false);
  assert.equal(actionEvidence(request, ['https://fixture.invalid/menu']).ok, true);
  assert.equal(actionEvidence({ route: 'phone' }, []).ok, true);
});

test('explicit app research, denied phone use and context-only answers retain their boundaries', () => {
  assert.deepEqual(plan('用小红书找 Surry Hills brunch').tools, ['phone_use']);
  assert.deepEqual(plan('推荐 Surry Hills brunch，不要操作手机').tools, ['web_search', 'fetch_url']);
  assert.deepEqual(plan('只根据已有对话推荐 brunch，不联网').tools, []);
  assert.equal(plan('打开设置', { capabilities: { executors: [], grants: [] } }).reason, 'PHONE_UNAVAILABLE');
});

test('a URL inside an explicitly requested phone browser workflow does not require a second fetch executor', () => {
  for (const text of [
    '使用 Chrome 浏览器打开 https://example.com，点击链接并停留在说明页。',
    'Open https://example.com in Firefox on my phone and follow the documentation link.',
    '在手机上打开 https://example.com，查看页面。',
  ]) {
    const result = plan(text);
    assert.equal(result.route, 'phone', text);
    assert.deepEqual(result.suggestedRequiredTools, ['phone_use'], text);
    assert.ok(result.availableTools.includes('fetch_url'), text);
  }
  assert.deepEqual(plan('读取 https://example.com').suggestedRequiredTools, ['fetch_url']);
  assert.deepEqual(plan('打开 https://example.com').suggestedRequiredTools, ['fetch_url']);
  assert.deepEqual(plan('不要操作手机，读取 https://example.com').suggestedRequiredTools, ['fetch_url']);
});

test('tool availability survives an unknown-language lookup hint and obeys current user restrictions', () => {
 const p=plan('Quel temps fera-t-il au concert ?');
 assert.ok(p.availableTools.includes('web_search'));
 assert.ok(p.availableTools.includes('fetch_url'));
 for(const text of ['不要使用任何工具','no tools please']){
  const blocked=plan(text); assert.deepEqual(blocked.availableTools,[]); assert.equal(blocked.nativeSearchAvailable,false);
 }
 assert.equal(plan('不要搜索，但读取 https://example.test/a').availableTools.includes('web_search'),false);
 assert.ok(plan('不要搜索，但读取 https://example.test/a').availableTools.includes('fetch_url'));
});

test('date-only follow-up retains a public lookup goal and explicit cancellation stops it', () => {
  const history = [{role:'user',content:'查一下墨尔本到悉尼的机票'}, {role:'assistant',content:'哪一天？'}];
  for (const content of ['10月31号','2026-10-31','下周三']) {
    assert.equal(publicLookupRequest(content, history), true);
  }
  assert.equal(publicLookupRequest('不用查了，帮我写首诗', history), false);
});

test('the object of a public search is not an instruction to operate that app', () => {
  for (const text of ['在网上搜索有哪些应用可以查天气', '在网页上查找哪些软件可以搜索文献', '搜索可以在手机上浏览图纸的应用', 'Search the web for apps that can find tickets', '在网上查找怎么用微信搜索聊天记录']) {
    const result = plan(text);
    assert.equal(result.route, 'http-search', text);
    assert.ok(!result.suggestedRequiredTools.includes('phone_use'),text);
    assert.equal(actionEvidence(result, []).ok,false,text);
  }
  for (const text of ['不要在阅读应用内搜索', '不要在星球 App 里查找', 'Do not search in the library app', '不要在微信内搜索']) {
    const result = plan(text);
    assert.equal(result.route, 'none', text);
    assert.equal(actionEvidence(result, []).ok, false, text);
    assert.notEqual(plan('第三个呢',{messages:[{role:'user',content:text}]}).route,'phone');
  }
  for (const text of ['不要在阅读应用内搜索，请搜索网页', '不要在微信内搜索，改用网页搜索']) {
    const result = plan(text);
    assert.equal(result.route,'http-search',text);
    assert.equal(actionEvidence(result,[]).ok,false,text);
  }
  for(const text of ['在阅读应用里搜索书名','请在星球 App 内查展览','Search for the author in the library app']) {
    assert.equal(plan(text).route,'phone',text);
  }
});

test('reading on screen and handing off an explicitly selected media result require distinct proofs', () => {
  for (const text of ['请查看当前页面', '查看打开的页面', '查看手机屏幕']) {
    const result = plan(text);
    assert.equal(result.route, 'phone',text);
    assert.equal(actionEvidence(result, []).ok, true);
  }
  for (const text of ['在网页搜索 B站视频，然后用哔哩哔哩打开找到的具体视频。不要在 App 内搜索，不要返回导航。', '在网页搜索 B站 视频，再打开具体视频，暂不返回导航']) {
    const result = plan(text);
    assert.equal(result.mediaHandoffRequested,true,text);
    assert.equal(actionEvidence(result, []).ok, false);
    assert.equal(actionEvidence(result, [], true).ok, true);
  }
  for(const text of ['在网页搜索 B站视频', '网上搜索有哪些应用支持打开视频', '在网页搜索 B站视频，不要打开手机']) {
    assert.equal(actionEvidence(plan(text), [], true).ok, false,text);
  }
});

test('the object of a denied search is not a request to use another provider', () => {
  for (const text of ['不要在微信里搜票价', '不希望在阅读App里搜索', 'Do not search in the library app for flights']) {
    const result = plan(text);
    assert.equal(result.route, 'none', text);
    assert.equal(actionEvidence(result, []).ok, false, text);
  }
  assert.equal(plan('不要在阅读应用里搜票价，请改用网上搜索票价').route, 'http-search');
});

test('a short control tap in the dedicated device UI preserves the confirmation path', () => {
  const device = {capabilities:{...capabilities,deviceTask:true}};
  for (const text of ['点发送','点下一页','按确认键']) {
    assert.equal(plan(text,device).route,'phone',text);
    assert.notEqual(plan(text).route,'phone',text);
  }
  for (const text of ['不要点击发送','取消','点心的价格是多少？','搜索哪些应用可以点餐','只根据对话回答，点发送']) {
    assert.equal(actionEvidence(plan(text, device),[]).ok,false,text);
  }
});
