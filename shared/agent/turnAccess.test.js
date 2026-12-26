import test from 'node:test';
import assert from 'node:assert/strict';
import { initialTurnPolicy, narrowTurnPolicy, TURN_LIMITS } from './turnAccess.js';
import { requestAllowsTool } from './retrieval/requestPolicy.js';

const tools = ['file_read','calculator','open_url','web_search','native_web_search'];
const allowed = policy => tools.filter(name => requestAllowsTool(name, policy));

test('the limits of a turn survive serialization, and nothing later grants a revoked capability',()=>{
  const reading = (...limits) => ({modes:{restrictions:'model'},ok:true,value:{restrictions:{sources:limits.map(limit=>({limit,source:'message'}))}}});
  const initial = initialTurnPolicy(reading('noLocalTools'));
  assert.deepEqual(allowed(initial),tools.slice(2));
  const saved = JSON.parse(JSON.stringify(initial));
  assert.deepEqual(saved,{localToolsForbidden:true});
  const amended = narrowTurnPolicy(saved,initialTurnPolicy(reading('noNetwork')));
  assert.deepEqual(allowed(amended),[]);
  assert.deepEqual(allowed(narrowTurnPolicy(amended,{})),[]);
  assert.deepEqual(allowed(initialTurnPolicy()),tools);
  assert.deepEqual(allowed(initialTurnPolicy(reading('noSearch'))),['file_read','calculator','open_url']);
  // Bits the word rules used to set may still be in a saved turn. They close nothing.
  assert.deepEqual(narrowTurnPolicy({}, {appSearchForbidden:true}),{});
  for (const key of TURN_LIMITS) assert.equal(narrowTurnPolicy(Object.freeze({[key]:true}),{[key]:false})[key],true);
});
