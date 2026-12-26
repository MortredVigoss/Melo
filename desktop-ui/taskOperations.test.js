import test from 'node:test';
import assert from 'node:assert/strict';
import {renderTaskOperations} from './taskOperations.js';

test('manual task release is available only for a current retryable receipt',()=>{
  const base={toolId:'extension-write',key:'0'.repeat(64),status:'uncertain',uncertain:1,retryAllowed:true};
  const allowed=renderTaskOperations('t',[base]);
  assert.match(allowed,/task-operation-retry/);
  assert.ok(allowed.includes('data-key="'+base.key+'"'));
  for(const patch of [{status:'running'},{status:'failed'},{status:'completed'},{uncertain:0},{retryAllowed:false},{retryAllowed:undefined},{key:'bad'}])
    assert.doesNotMatch(renderTaskOperations('t',[{...base,...patch}]),/task-operation-retry/);
  const review=renderTaskOperations('t',[{...base,toolId:'<input>',recoveryPath:'<img>',retryAllowed:false}]);
  assert.doesNotMatch(review,/<img>|<input>|task-operation-retry/);
  assert.match(review,/&lt;img&gt;/);
});
