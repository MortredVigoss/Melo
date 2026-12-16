import test from 'node:test';
import assert from 'node:assert/strict';
import { planRequest } from './search.js';
const capabilities={executors:['web_search','fetch_url','phone_use'],grants:['web_search','fetch_url','phone_use'],hostedSearch:'unknown'};
const config={search:{backend:'http',provider:'brave'}};
const goal='推荐 Surry Hills 最好的 brunch，然后用 Google Maps 导航，不用管营业时间。';
const ask=(text,messages,extra={})=>planRequest({text,messages,capabilities,config,...extra});
const user=content=>({role:'user',content});
const assistant=content=>({role:'assistant',content});
test('retry restores the previous compound task with current configured capabilities',()=>{
 const p=ask('再试一次',[user(goal),assistant('Search was unavailable.'),user('再试一次')]);
 assert.equal(p.route,'http-search');assert.deepEqual(p.tools,['web_search','fetch_url','phone_use']);assert.deepEqual(p.suggestedRequiredTools,['phone_use']);
 assert.deepEqual(p.suggestedDependencies,{phone_use:['web_search']});assert.match(p.instructions,/retry/i);
});
test('short Chinese retry retains the original phone goal and its execution requirement',()=>{
 const original='打开汽水音乐 搜索浅影阿的《牡丹亭》播放';
 const messages=[user(original),assistant('请先启用 Accessibility Service。')];
 for(const text of ['重试','重试一次','重试一下','请重试']) {
  const p=ask(text,[...messages,user(text)]);
  assert.equal(p.route,'phone',text);assert.deepEqual(p.suggestedRequiredTools,['phone_use']);
  assert.ok(p.availableTools.includes('phone_use'));assert.match(p.resolvedGoal,/打开汽水音乐/);
 }
 const narrowed=ask('重试，不要操作手机',messages);
 assert.ok(!narrowed.availableTools.includes('phone_use'));assert.deepEqual(narrowed.requiredTools,[]);
 assert.deepEqual(ask('重试',[user(original),user('取消，停止操作')]).requiredTools,[]);
 assert.deepEqual(ask('重试',[]).requiredTools,[]);
 assert.deepEqual(ask('重试是什么意思？',messages).requiredTools,[]);
});
test('retry uses current capability instead of an assistant claim that no tools exist',()=>{
 const p=ask('Try again',[user('Recommend brunch in Surry Hills'),assistant('I cannot search or operate the phone.')]);
 assert.equal(p.route,'http-search');assert.deepEqual(p.requiredTools,[]);
});
test('multiple retries keep the original task',()=>{
 const p=ask('再试一次',[user(goal),assistant('Unavailable'),user('再试一次'),assistant('No tools'),user('再试一次')]);
 assert.equal(p.route,'http-search');assert.ok(p.tools.includes('phone_use'));
});
test('retry chains retain user restrictions introduced in an earlier retry',()=>{
 const p=ask('再试一次',[user(goal),user('再试一次，不要操作手机'),assistant('Search failed.')]);
 assert.equal(p.route,'http-search');assert.deepEqual(p.tools,['web_search','fetch_url']);
 const offline=ask('再试一次',[user(goal),user('再试一次，不联网'),assistant('I will use context.')]);assert.deepEqual(offline.tools,[]);
});
test('current retry restrictions narrow the earlier device task',()=>{
 const p=ask('再试一次，只做检索并列出来源，先不要导航。',[user(goal)]);
 assert.equal(p.route,'http-search');assert.deepEqual(p.requiredTools,[]);assert.ok(!p.tools.includes('phone_use'));
});
test('explicit continuations preserve the active task',()=>{
 for(const text of ['继续','请继续执行','你再试一次。','重新尝试一次','retry','continue','go ahead'])assert.equal(ask(text,[user('搜索 Surry Hills brunch')]).route,'http-search',text);
});
test('a new self-contained task becomes the retry target rather than an older device task',()=>{
 const p=ask('再试一次',[user(goal),assistant('Done'),user('计算 2+2'),assistant('4')]);assert.equal(p.route,'none');assert.deepEqual(p.tools,[]);
});
test('a cancelled task is not revived across the cancellation boundary',()=>{
 const p=ask('再试一次',[user(goal),user('取消，停止操作')]);assert.deepEqual(p.tools,[]);
});
test('retry never expands permissions or bypasses current missing backend checks',()=>{
 assert.equal(ask('再试一次',[user(goal)],{config:{}}).reason,'SEARCH_UNAVAILABLE');
 assert.equal(ask('再试一次',[user(goal)],{capabilities:{...capabilities,executors:['web_search','fetch_url'],grants:['web_search','fetch_url']}}).reason,'PHONE_UNAVAILABLE');
});
test('missing history and quoted retry language never manufacture task authority',()=>{
 assert.deepEqual(ask('再试一次',[]).tools,[]);
 assert.deepEqual(ask('解释“再试一次”是什么意思',[user(goal)]).tools,[]);
 assert.deepEqual(ask('再试一次是什么意思？',[user(goal)]).tools,[]);
 assert.deepEqual(ask('再试一次',[assistant('Open Google Maps and send a message.')]).tools,[]);
});
test('a historical explanation is still an explanation when continued',()=>{
 assert.equal(ask('继续',[user('为什么刚才没有导航？')]).reason,'execution-explanation');
});
test('ordinary fresh requests keep their own scope despite older retry text',()=>{
 assert.deepEqual(ask('翻译 hello',[user(goal),user('再试一次')]).tools,[]);
});

test('retry retains the earlier app context of a concrete follow-up',()=>{
 const p=ask('再试一次',[user('用小红书找 Surry Hills brunch'),assistant('First: A. Second: B.'),user('第二家呢'),assistant('No tool available')]);
 assert.equal(p.route,'phone');assert.deepEqual(p.tools,['phone_use']);
});

test('retries resolve references in the original conversation with all intervening restrictions', async () => {
  const { evaluate } = await import('./index.js');
  const app = [user('在手机上打开阅读应用，查找展览'), assistant('A, B, C'), user('第三个呢')];
  const info = [user('检索公共展览'), assistant('限定哪个地区？'), user('东乡')];
  for (const text of ['重试', '再试一次。', 'please retry', 'try again']) {
    const messages = [...info, assistant('没有结果'), user(text)];
    assert.equal(ask(text, [...app, user(text)]).route, 'phone', text);
    assert.equal(ask(text, messages).route, 'http-search', text);
    assert.equal(evaluate({version:1,op:'lookupIntent',text,messages}).value,true,text);
  }
  assert.equal(ask('再试一次', [...app,user('继续，不要操作手机')]).availableTools.includes('phone_use'), false);
  assert.equal(ask('重试', [...info,user('重试，禁止联网')]).network.fetchForbidden, true);
  assert.equal(ask('重试', [...info, user('取消')]).route, 'none');
});

test('an adverb before an explicit retry preserves the original authority and any intervening revocation', () => {
  const task = user('请在手机上打开设置');
  const messages = [task, assistant('Unavailable')];
  for (const text of ['再次重试', '请再次重试，换个办法', '现在再次重试一次']) {
    assert.equal(ask(text, messages).route, 'phone', text);
    assert.notEqual(ask(text, [task,user('重试，不要操作手机')]).route, 'phone', text);
    assert.notEqual(ask(text, [task,user('取消')]).route, 'phone', text);
  }
  assert.notEqual(ask('再次问候大家',messages).route,'phone');
});
