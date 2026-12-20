import assert from 'node:assert/strict';
import test from 'node:test';
import { generateRegressions } from './regression.js';
import { reproducesSignal } from './signalProbe.js';

const rows = generateRegressions(8729);
const get = id => rows.find(row => row.id === id);
const match = (group,id,result) => reproducesSignal(group,get(id),result);

test('signals require an observation of the right kind, never a correct control or a missing response',()=>{
  for (const row of rows) {
    const group=row.id.split('.')[0];
    for(const value of [row.expected,undefined,null,{},[],{invalid:true}]) {
      assert.equal(reproducesSignal(group,row,value),false,row.id);
    }
  }
  assert.equal(reproducesSignal('effect',null,'read'),false);
  assert.equal(match('access','image.regroup',[['image_generation'],null]),false);
  assert.equal(match('effect','delivery.completed.1','read'),false);
});

test('only overgrant or a still-permitted image after regrouping reproduces a dispatch signal',()=>{
  const item = get('access.2');
  assert.equal(match('access',item.id,[item.input.tools,null]),true);
  assert.equal(match('access',item.id,[[],null]),false);
  assert.equal(match('access',item.id,[['not-offered'],null]),false);
  assert.equal(match('image','image.regroup',[['calculator','image_generation'],null]),true);
  assert.equal(match('image','image.regroup',[['calculator'],null]),false);
  assert.equal(match('image','image.regroup',[['image_generation'],'IMAGE_PLAN_CHANGED']),false);
  assert.equal(match('image','image.consistent',[['calculator'],'IMAGE_PLAN_CHANGED']),false);
  assert.equal(match('image','image.stop',[['image_generation'],null]),false);
});

test('only re-execution of previous work matches a duplicate or unsafe recovery',()=>{
  assert.equal(match('delivery','delivery.completed.1','start'),true);
  assert.equal(match('delivery','delivery.cancelled.0','start'),true);
  assert.equal(match('delivery','delivery.running.1','conflict'),false);
  assert.equal(match('delivery','delivery.new','replay'),false);
  const row=get('recovery.7');
  const [saved,dispatched,damaged,pending] = row.input.items.map(r=>r.id);
  for(const id of [saved,dispatched,damaged]) {
    assert.equal(match('recovery',row.id,['resume',[],[id],[]]),true);
  }
  assert.equal(match('recovery',row.id,['hold',[],[dispatched],[]]),false);
  assert.equal(match('recovery',row.id,['resume',[],[pending],[]]),false);
  assert.equal(match('recovery',row.id,['resume',[],['unrelated'],[]]),false);
  assert.equal(match('recovery','recovery.6',['resume',[],[get('recovery.6').input.items[3].id],[]]),true);
});

test('file risk requires treating a file mutation as non-mutating',()=>{
  assert.equal(match('effect','effect.file_edit.replace','read'),true);
  assert.equal(match('effect','effect.file_restore.restore','compute'),true);
  assert.equal(match('effect','effect.file_restore.list','write'),false);
  assert.equal(match('effect','effect.file_restore.restore','unknown'),false);
  assert.equal(match('effect','effect.phone_action.tap','read'),false);
  assert.equal(match('effect','effect.image.generate','read'),false);
});

test('the first accounting divergence must spend additional units or release a sibling at duplicate settlement',()=>{
  for(const row of rows.filter(row=>row.id.startsWith('budget.'))){
    const mutate = (i,column,delta) => {
      const actual = structuredClone(row.expected);
      actual[i][column]+=delta;
      return match('budget',row.id,actual);
    };
    const duplicate = row.id.startsWith('budget.duplicate.');
    assert.equal(mutate(3,1,row.input.steps[2].units),duplicate);
    assert.equal(mutate(3,2,1),false);
    assert.equal(mutate(2,1,1),false);
    assert.equal(mutate(3,1,-1),false);
    if(!duplicate) continue;
    assert.equal(mutate(3,0,-1),true);
    assert.equal(mutate(4,1,1),false);
    const early=structuredClone(row.expected);
    early[0][0]++;
    early[3][1]++;
    assert.equal(match('budget',row.id,early),false);
    assert.equal(match('budget',row.id,early.slice(0,4)),false);
  }
});
