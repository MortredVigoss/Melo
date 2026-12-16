import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSearchRoutingPrompt } from './searchRouter.js';
import { productSearchPlan } from '../testSupport/searchPlanFixture.js';

// Through the planner a real turn uses (see searchRouter.test.js for why these
// no longer call the old desktop planner). `http` is an API-key connection with
// a search backend configured; `hosted` is a connection with verified hosted search.
const plan = (text, messages = [], search = 'http') => productSearchPlan(text, { messages, search });

for (const text of ['Surry Hills 有什么好吃的饭店', '推荐几家悉尼适合周末吃 brunch 的餐厅', 'Any good brunch near Surry Hills?', '墨尔本住哪家酒店合适', 'Which laptop would you recommend for travel?']) {
  test(`natural recommendation has a public search route: ${text}`, () => {
    const actual = plan(text);
    assert.equal(actual.route, 'melo-web');
    assert.deepEqual(actual.exposedNetworkTools, ['web_search', 'fetch_url']);
    assert.equal(plan(text, [], 'hosted').route, 'codex-native');
    assert.match(buildSearchRoutingPrompt(actual), /Retrieve public evidence when needed/);
  });
}
for (const text of ['今天我吃了 brunch 很开心', 'I went to a restaurant yesterday.', '请翻译“Any good brunch near Surry Hills?”', '推荐餐厅的算法如何实现', '不要联网，推荐悉尼餐厅', '不要搜索，推荐悉尼餐厅']) {
  test(`recommendation routing preserves the task boundary: ${text}`, () => assert.equal(plan(text).route, 'none'));
}
test('related follow-ups keep a public task, but do not cross denial, cancellation or topic changes', () => {
  const first = 'Surry Hills 有什么好吃的饭店';
  assert.equal(plan('那家周日有停车位吗', [first]).route, 'melo-web');
  assert.equal(plan('那营业到几点', [first, '那家周日有停车位吗']).route, 'melo-web');
  for (const boundary of ['不要再搜索', '取消', '帮我写一首诗']) {
    assert.equal(plan('那家呢', [first, boundary]).route, 'none', boundary);
  }
  // A search inside an app is a different task: the follow-up belongs to it and
  // never falls back to a public web search (on a host without phone control the
  // planner reports that capability as missing).
  const inApp = plan('那家呢', [first, '在小红书搜索餐厅']);
  assert.ok(!['melo-web', 'codex-native'].includes(inApp.route), inApp.route);
  assert.deepEqual(inApp.exposedNetworkTools, []);
});
test('the route reflects current tool grants and reports missing search without device fallback', () => {
  const text = 'Surry Hills 有什么好吃的饭店';
  const denied = productSearchPlan(text, { search: 'http', tools: ['browser_open'] });
  assert.equal(denied.route, 'unavailable');
  assert.equal(denied.reason, 'SEARCH_NOT_GRANTED');
  assert.match(buildSearchRoutingPrompt(denied), /Search is unavailable \(search-unavailable: SEARCH_NOT_GRANTED\)/);
  assert.match(buildSearchRoutingPrompt(denied), /do not invent retrieved evidence or use a screen as a fallback/);
  // Granted but nothing to search with: said in the planner's own words too.
  const noBackend = productSearchPlan(text, { search: 'none' });
  assert.equal(noBackend.reason, 'SEARCH_UNAVAILABLE');
  assert.match(buildSearchRoutingPrompt(noBackend), /Do not invent current facts or open phone apps as a fallback/);
  assert.equal(productSearchPlan(text, { search: 'http', tools: ['web_search'] }).route, 'melo-web');
  assert.equal(productSearchPlan('Any good brunch?', { search: 'hosted', tools: ['web_search'] }).route, 'codex-native');
});

test('recommendations are independent of a catalogue of businesses or products', () => {
  for (const text of ['推荐几家能修古董钟的店', '附近有哪些可以预约的陶艺工坊？', 'Any good public observatories nearby?', 'Which field recorder would you recommend?']) {
    assert.equal(plan(text).route, 'melo-web', text);
    assert.equal(plan(text, [], 'hosted').route, 'codex-native', text);
  }
  for (const text of ['我昨天推荐了一家餐厅', '翻译“天气”', 'Any good ideas for my draft?', '解释推荐系统如何实现', '我喜欢这个天气', 'The weather was lovely.', '我有一台录音机']) {
    assert.equal(plan(text).route, 'none', text);
  }
});

test('a short clarification needs an open lookup, not a particular industry vocabulary', () => {
  const start = '帮我搜索公共展览的预约名额';
  const open = [start, { role:'assistant', content:'还要限定哪个地区？' }];
  for (const text of ['大西北', 'South Coast', '仅限室外', '两大一小']) {
    assert.equal(plan(text, open).route, 'melo-web', text);
    assert.equal(plan(text).route, 'none', text);
  }
  for (const text of ['那帮我写首诗', '先取消', '另一个问题', '翻译这个词', '不要联网', '读取我的备忘录', '今天天气真好', '那你叫什么名字？']) {
    assert.equal(plan(text, open).route, 'none', text);
  }
  for (const text of ['2026年', '没行李', '好的', '大西北']) {
    assert.equal(plan(text, [start, {role:'assistant',content:'已返回全部结果。'}]).route, 'none', text);
  }
  assert.equal(plan('那家呢', [start, '换个话题']).route, 'none');
  assert.equal(plan('还是先不要联网', open).route, 'none');
});

test('a volatile term alone cannot override the requested operation or turn a statement into a question', () => {
  for (const text of ['播放天气之子', 'Play Weather Report', '讲讲天气变化的原理', '把汇率记录到笔记里', '今天天气挺不错的', '她讲的故事叫明天的天气', 'Explain flight dynamics', 'Write about currency exchange rates']) {
    assert.equal(plan(text).route, 'none', text);
  }
  for (const text of ['这周空气质量怎么样？', '下周潮汐情况如何', '请联网检索展品修复记录', '附近有哪些可以实习的地方？', 'Where can I get a spare tyre nearby?', '明天气温', 'weather in Wellington']) {
    assert.equal(plan(text).route, 'melo-web', text);
  }
});

test('a clarification uses the shared confirmation protocol and rejects refusal, unrelated conversation and identifiers', () => {
  const lookup = '查询博物馆的开放时间';
  const open = [lookup, { role:'assistant', content:'要指定区域吗？' }];
  for (const text of ['不是', 'No.', 'NO', '这个不需要', '那我们闲聊吧', '谢谢', '123456789012345678', '这次不想查了']) {
    for (const messages of [open, [lookup]]) assert.equal(plan(text, messages).route, 'none', text);
  }
  for (const text of ['please do', '是', '对', '好的', 'yes']) {
    for (const messages of [open, [lookup]]) assert.equal(plan(text, messages).route, 'melo-web', text);
  }
});

test('an assistant question cannot turn refusal or private data into a public search request', () => {
  const history = ['查询剧院票价', {role:'assistant',content:'请选择城市？'}];
  for (const text of ['不查了', '不，谢谢', '不是这个', 'Not now', '密码: abcdef', '邮箱是 user@example.test', '电话 0123 456 789', '个人住址在湖边', 'token = abcdef', '这家账号: 11', '先别搜']) {
    assert.equal(plan(text, history).route, 'none', text);
    assert.equal(plan(text, history, 'hosted').route, 'none', text);
  }
});
