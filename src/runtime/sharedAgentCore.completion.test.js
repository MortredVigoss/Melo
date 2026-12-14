import test from 'node:test';
import assert from 'node:assert/strict';
import { createCoreTurn } from './sharedAgentCore.js';

test('Node host forwards displayed citations without inventing source execution', () => {
  const turn = createCoreTurn({ allowedTools: ['web_search'], clock: () => 0 });
  const url = 'https://fixture.invalid/menu';
  const receipt = citations => turn.receipt('Research Sydney brunch', 'A cafe serves breakfast.', '', {route: 'http-search'}, citations);
  assert.equal(receipt([{url}]).outcome, 'blocked');
  turn.observeNative({id: 'search', name: 'native_web_search', status: 'completed', sources: [
    {url, reading: 'extracted', text: 'A local cafe serves a morning meal including eggs and pancakes every day.'},
  ]});
  assert.equal(receipt([]).reason, 'RELEVANT_READ_SOURCE_MISSING');
  assert.equal(receipt([{url: 'https://invented.invalid/menu'}]).reason, 'RELEVANT_READ_SOURCE_MISSING');
  assert.equal(receipt([{url}]).outcome, 'completed');
  assert.equal(receipt([{url}]).goalState, 'supported');
});

test('the host binds only applied trash paths, including uncited changes from failed batches',()=>{
  const root='/workspace';
  function check(goal,name,args,meta,ok,expected,withWrite=false) {
    const turn=createCoreTurn({goal,workspacePath:root,allowedTools:['file_write',name]});
    const ids=[];
    function apply(call,result){
      turn.update('request');turn.update('calls',{calls:[call]});
      assert(turn.permits(call.id));
      turn.results([{call,result}]);
    }
    if(withWrite)apply({id:'write',name:'file_write',arguments:{path:'a.txt',content:'a'}},{ok:true,output:'ok'});
    apply({id:'batch',name,arguments:args},{ok,meta,output:'ok'});
    ids.push(withWrite?'write':'batch');
    assert(turn.candidate('done'));
    const verdict=turn.review(JSON.stringify({decision:'complete',reasonType:'fulfilled',turnKind:'task',
      requirements:[{text:'交付',kind:'external_effect',status:'met',evidenceIds:ids}]}));
    assert.equal(verdict.decision==='complete',expected,goal);
    assert.equal(turn.receipt(goal,'done','').outcome==='completed',expected,goal);
  }
  const args={paths:['b.txt','dir/c.txt']}, both={removed:['/workspace/b.txt','/workspace/dir/c.txt'],failed:[]};
  check('创建 a.txt，不要删除 b.txt','file_delete',args,both,true,false,true);
  check('删除 b.txt 和 dir/c.txt','file_delete',args,both,true,true);
  check('删除 c.txt','file_delete',args,both,true,false);
  const partial={removed:['/workspace/b.txt'],failed:[{path:'/workspace/dir/c.txt',reason:'busy'}]};
  check('创建 a.txt，不要删除 b.txt','file_delete',args,partial,false,false,true);
  check('创建 a.txt，不要删除 dir/c.txt','file_delete',args,partial,false,true,true);
  check('删除 b.txt 和 dir/c.txt','file_delete',args,partial,false,false);
  check('删除 b.txt','file_delete',{paths:['b.txt']},{},true,false);
  const restore={action:'restore',operationId:'operation'},meta={restored:['/workspace/b.txt'],skipped:[{path:'/workspace/c.txt',reason:'exists'}]};
  check('恢复 b.txt','file_restore',restore,meta,true,true);
  check('恢复 c.txt','file_restore',restore,meta,true,false);
  check('恢复文件','file_restore',restore,{...meta,restored:[]},true,false);
  check('创建 a.txt，不要恢复 b.txt','file_restore',restore,meta,true,false,true);
  check('创建 a.txt，不要恢复 c.txt','file_restore',restore,meta,true,true,true);
});
