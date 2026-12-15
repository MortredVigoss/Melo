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
