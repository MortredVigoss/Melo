import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from './index.js';
import { narrowTurnPolicy, TURN_LIMITS } from './turnAccess.js';

const tools = ['file_read','calculator','open_url','web_search','native_web_search','image_generation'];
function access(input) {
  const result = evaluate({version:1,op:'turnAccess',tools,...input});
  assert.equal(result.ok,true);
  return result.value;
}

test('portable decisions survive serialization, new text cannot grant a revoked capability',()=>{
  const initial = access({text:'请使用工具，但不要使用本地工具'});
  assert.deepEqual(initial.allowed,tools.slice(2));
  const saved = JSON.parse(JSON.stringify(initial.policy));
  assert.deepEqual(saved,{localToolsForbidden:true});
  const amended = access({policy:saved,texts:['不要联网','请再搜索一次']});
  assert.deepEqual(amended.allowed,[]);
  assert.deepEqual(access({policy:amended.policy}).allowed,[]);
  assert.deepEqual(access({}).allowed,tools);
  assert.deepEqual(access({policy:{unknown:true}}).allowed,[]);
  assert.deepEqual(access({denied:true}).allowed,[]);
  assert.deepEqual(access({texts:['不要搜索']}).allowed,['file_read','calculator','open_url','image_generation']);
  for (const key of TURN_LIMITS) {
    const prior = Object.freeze({[key]:true});
    assert.equal(narrowTurnPolicy(prior,{[key]:false})[key],true);
  }
});

test('only amendments supersede a bound image plan and do not revoke unrelated tools',()=>{
  const plan={grouping:'separate',ids:['a','b','c'],count:3};
  const text='逐张修改这三张图片';
  for (const note of ['改成合并输出','only edit photo 2','只处理前两张','改为只输出一张']) {
    const result=access({text,plan,amendments:[note]});
    assert.equal(result.imageStop,'IMAGE_PLAN_CHANGED',note);
    assert.equal(result.allowed.includes('image_generation'),false,note);
    assert.equal(result.allowed.includes('calculator'),true,note);
    assert.equal(access({policy:result.policy,plan,amendments:['继续逐张处理']}).allowed.includes('image_generation'),false);
  }
  for (const note of [text,'edit these separately','仍然逐张处理','只输出三张','“合并”是我的标题']) {
    const result=access({text,plan,amendments:[note]});
    assert.ok(result.allowed.includes('image_generation'),note);
  }
  assert.equal(access({plan,amendments:['不要再生成图片']}).imageStop,'IMAGE_PERMISSION_REVOKED');
  assert.ok(access({text:'生成三张图片'}).allowed.includes('image_generation'));
});

test('image control verbs consume their own object, leaving quotes and unrelated actions intact',()=>{
  const plan={grouping:'separate',count:2,ids:['a','b']};
  for (const note of ['暂停生成图片','先停一下','Stop generating more images','Pause the remaining image requests',
    '画像の生成を中止してください','이미지 생성 중지','Pausa la generación de imágenes']) {
    assert.equal(access({plan,amendments:[note]}).imageStop,'IMAGE_PERMISSION_REVOKED',note);
  }
  for (const note of ['请不要暂停生图','暂停处理文件','标题是“请停止生成图片”','Do not pause image generation',
    'Stop generating code','The title is "pause image generation".']) {
    assert.ok(access({plan,amendments:[note]}).allowed.includes('image_generation'),note);
  }
});
