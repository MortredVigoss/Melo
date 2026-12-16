// This fixture asserts Chinese copy explicitly; production defaults follow the device.
import { setLanguage as setFixtureLanguage } from './i18n.js';
setFixtureLanguage('zh-CN');
import { PROVIDER_DEFAULTS } from '../shared/agent/providerDefaults.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  renderImageSettings,
  renderImageTaskControls,
  consumeImageTask,
  restoreImageTask,
  handleImageInput,
  handleImageAction,
  clearImageTask, imageTaskForSend, selectImageDraft, validateImageDraft, forgetImageDraft, maskFits, resetImageDrafts,
} from './imageControls.js';

test('image options keep engine, model and reference choices visible and in sync with submitted task', async () => {
  const config = {
    authMode: 'codex',
    model: 'gpt-6-astra',
    llmConnections: {
      profiles: [
        { id: 'a', name: 'Codex', authMode: 'codex' },
        { id: 'b', name: 'API', authMode: 'api-key', hasKey: true },
      ],
    },
  };
  assert.match(renderImageSettings(config), /value="gpt-6-astra"/);
  restoreImageTask({
    action: 'edit',
    references: [
      { attachmentId: 'removed', role: 'style' },
      { attachmentId: 'original', role: 'subject' },
    ],
    mask: 'old-mask',
    maskSourceId: 'removed',
  });
  const html = renderImageTaskControls([
    { id: 'original', kind: 'image', title: '<img src=x onerror=alert(1)>' },
  ]);
  assert.match(html, /&lt;img/);
  assert.doesNotMatch(html, /移除遮罩/);
  const task = consumeImageTask();
  assert.equal(task.mask, undefined);
  assert.deepEqual(task.references, [{ attachmentId: 'original', role: 'subject' }]);
  assert.equal(consumeImageTask(), null);
  await handleImageAction('image-task-toggle', { config, attachments: [], render() {} });
  handleImageInput({ dataset: { imageTask: 'count' }, value: '3' }, config);
  assert.equal(consumeImageTask().count, 3);
  clearImageTask();
});

test('creation and editing expose per-image inspection with honest cost and retry language',()=>{
  for(const action of ['generate','edit']){
    restoreImageTask({action,inspect:true,references:[]});
    const html=renderImageTaskControls([]);
    assert.match(html,/data-image-task="inspect" checked/);assert.match(html,/每张额外一次视觉请求/);assert.match(html,/不自动重生成/);
    assert.equal(consumeImageTask().inspect,true);
  }
  clearImageTask();
});

test('image settings require edit, keep failed drafts, and lock only after save acknowledgement',async()=>{
 const config={imageSettings:{engine:'codex-oauth',codexModel:'gpt-6.1-sol'}};
 let requests=0,fail=true;
 const context={config,attachments:[],render(){},refresh:async()=>{},api:async(_path,{body})=>{requests++;if(fail)throw new Error('offline');assert.equal(body.imageSettings.codexModel,'gpt-6-astra');}};
 const input={dataset:{imageSetting:'codexModel'},value:'gpt-6-astra'};
 assert.match(renderImageSettings(config),/<fieldset[^>]*disabled/);
 handleImageInput(input,config);await handleImageAction('image-settings-save',context);assert.equal(requests,0);
 await handleImageAction('image-settings-edit',context);handleImageInput(input,config);
 assert.match(renderImageSettings(config),/data-edit-status="dirty"/);assert.equal(requests,0);
 await handleImageAction('image-settings-save',context);assert.match(renderImageSettings(config),/data-edit-status="error"/);assert.match(renderImageSettings(config),/value="gpt-6-astra"/);
 fail=false;await handleImageAction('image-settings-save',context);assert.equal(requests,2);assert.match(renderImageSettings(config),/data-edit-status="saved"/);assert.match(renderImageSettings(config),/<fieldset[^>]*disabled/);
});


test('image settings share registry defaults while keeping saved opaque model IDs', () => {
  const codex = renderImageSettings({authMode:'api-key'});
  assert.ok(codex.includes(`value="${PROVIDER_DEFAULTS.chat.codex}"`));
  const api = renderImageSettings({imageSettings:{engine:'openai-api'}});
  assert.ok(api.includes(`value="${PROVIDER_DEFAULTS.media.image}"`));
  assert.match(renderImageSettings({imageSettings:{engine:'openai-api',model:'custom-image-endpoint'}}), /value="custom-image-endpoint"/);
  assert.match(renderImageSettings({imageSettings:{engine:'codex-oauth',codexModel:'custom-language-endpoint'}}), /value="custom-language-endpoint"/);
});

test('closing image options preserves all draft settings until explicit reset', async () => {
  const task = { action:'auto', count:3, detail:'high', ocr:true, inspect:true, mask:'fixture', maskSourceId:'one',
    references:[{ attachmentId:'one', role:'subject', crop:{ x:10, y:5, width:80, height:90 } }] };
  const context = { config:{}, attachments:[{ id:'one', kind:'image' }], render() {} };
  restoreImageTask(task);
  for (let i = 0; i < 2; i++) {
    await handleImageAction('image-task-toggle',context);
    renderImageTaskControls(context.attachments);
  }
  assert.deepEqual(consumeImageTask(), task);
  restoreImageTask(task);
  await handleImageAction('image-task-clear',context);
  assert.equal(consumeImageTask(), null);
});

test('search, overview, prepared turns and late retries keep image options with their own chat', () => {
  const a = {action:'auto', count:8, inspect:true, references:[]};
  renderImageTaskControls([], 'a');
  restoreImageTask(a);
  renderImageTaskControls([], 'b');
  assert.equal(imageTaskForSend(null, 'b'), null);
  renderImageTaskControls([], null);
  assert.equal(imageTaskForSend(null, null), null);
  renderImageTaskControls([], 'a');
  assert.equal(imageTaskForSend({content:'prepared'}, 'a'), null);
  assert.deepEqual(imageTaskForSend({imageTask:{count:1}}, 'a'), {count:1});
  assert.deepEqual(imageTaskForSend(null, 'a'), a);
  selectImageDraft('b');
  restoreImageTask(a, 'a', true);
  assert.equal(consumeImageTask(), null);
  selectImageDraft('a');
  restoreImageTask({...a, count:4});
  restoreImageTask(a, 'a', true);
  assert.equal(consumeImageTask().count, 4);
  selectImageDraft(null);
});

test('image draft limits survive redraw and combined percentage bounds are checked without the form', () => {
  restoreImageTask({count:0, references:[]});
  assert.match(renderImageTaskControls([]), /data-image-task="count"[^>]*value="0"/);
  assert.equal(validateImageDraft(null), false);
  for (const crop of [{x:50,y:0,width:100,height:100},{x:0,y:60,width:1,height:41},{x:0,y:0,width:0,height:10}]) {
    restoreImageTask({references:[{attachmentId:'a',crop}]});
    assert.equal(validateImageDraft(null),false);
  }
  restoreImageTask({count:20,references:[{attachmentId:'a',crop:{x:50,y:1,width:50,height:99}}]});
  assert.equal(validateImageDraft(null), true);
  clearImageTask();
});

test('retained mask budget protects drafts and releases deleted owners', () => {
  resetImageDrafts();
  selectImageDraft('a');
  restoreImageTask({count:2, references:[], mask:'mask'});
  selectImageDraft('b');
  assert.equal(maskFits({length:32 * 1024 * 1024}),false);
  forgetImageDraft('a');
  assert.equal(maskFits({length:32 * 1024 * 1024}),true);
  assert.equal(consumeImageTask('a'),null);
  resetImageDrafts();
});

test('an untouched auto form can be inspected but does not enter requests or parked drafts',async()=>{
  const {resetImageDrafts,peekImageTask}=await import('./imageControls.js');
  resetImageDrafts();
  const toggle=()=>handleImageAction('image-task-toggle',{config:{},attachments:[],render(){}});
  await toggle();assert.equal(peekImageTask(),null);
  assert.equal(consumeImageTask().action,'auto');
  await toggle();assert.equal(imageTaskForSend(null,null),null);
  await toggle();assert.equal(consumeImageTask(null,{configuredOnly:true}),null);
  await toggle();handleImageInput({dataset:{imageTask:'count'},value:'4'},{});
  assert.equal(peekImageTask().count,4);
  assert.equal(imageTaskForSend(null,null).count,4);
});
