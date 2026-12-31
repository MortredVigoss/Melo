import test from 'node:test';
import assert from 'node:assert/strict';
import {observeTurnPaint} from './turnTiming.js';

test('only visible text, current ownership and a new frame produce one measurement',()=>{
  const queue=[],samples=[];
  let visible=true;
  const paint=observeTurnPaint(5,()=>visible,{now:()=>15,measure:(_,sample)=>samples.push(sample)},fn=>queue.push(fn));
  paint('  ');
  assert.equal(queue.length,0);
  paint('first');paint('duplicate');
  queue.shift()();visible=false;queue.shift()();
  assert.equal(samples.length,0);
  visible=true;
  paint('new');
  queue.shift()();queue.shift()();paint('late');
  assert.deepEqual(samples,[{start:5,end:15}]);
  assert.equal(queue.length,0);
});
