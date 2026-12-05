import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,writeFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequestContext } from './requestContext.js';
import { runWithRequestContext } from './requestScope.js';
import { beginUsage,readUsageLedger,resolveUsageConnection } from './usageLedger.js';
import { createOpenAICompatibleReply } from '../openai.js';
const options={authMode:'api-key',baseUrl:'https://future.example/v1',apiKey:'test-secret',model:'new-model',providerProfile:'fast',messages:[{role:'user',content:'test'}]};
async function fixture(policy,work) {
  const home=mkdtempSync(join(tmpdir(),'melo-budget-'));
  writeFileSync(join(home,'config.json'),JSON.stringify({llmProfiles:{one:{id:'one',...options,usageBudget:policy}}}));
  try { return await runWithRequestContext(createRequestContext({home,runId:'shared-task'}),()=>work(home)); }
  finally {rmSync(home,{recursive:true,force:true});}
}
test('durable reservation survives reload; concurrent siblings cannot pass cap',()=>fixture({limits:[{period:'day',metric:'requests',max:1}]},async home=>{
  const r=beginUsage(options); assert.equal(readUsageLedger(home).entries[0].status,'pending');
  assert.throws(()=>beginUsage(options),{code:'BUDGET_EXCEEDED'});
  r.settle(null,'cancelled');r.settle({prompt_tokens:100,completion_tokens:100});
  const row=readUsageLedger(home).entries[0];assert.equal(row.status,'cancelled');assert.equal(row.cost,null);
  assert.equal(JSON.stringify(row).includes('test-secret'),false);
}));
test('budget refusal and prior cancellation prevent provider dispatch',()=>fixture({limits:[{period:'day',metric:'requests',max:0}]},async home=>{
  let sent=0;const original=globalThis.fetch;globalThis.fetch=async()=>{sent++;throw new Error('must not send');};
  try { await assert.rejects(createOpenAICompatibleReply(options),{code:'BUDGET_EXCEEDED'});const abort=new AbortController();abort.abort();await assert.rejects(createOpenAICompatibleReply({...options,signal:abort.signal}));assert.equal(sent,0);assert.equal(readUsageLedger(home).entries.length,0); }
  finally {globalThis.fetch=original;}
}));
test('provider failures remain in ledger independently of reply finalization',()=>fixture({},async home=>{
  const original=globalThis.fetch;let sent=0;globalThis.fetch=async()=>{sent++;throw new Error('connection lost');};
  try {await assert.rejects(createOpenAICompatibleReply(options),/connection lost/);assert.equal(sent,1);assert.equal(readUsageLedger(home).entries[0].status,'failed');assert.equal(readUsageLedger(home).entries[0].cost,null);}
  finally {globalThis.fetch=original;}
}));
test('replaced or removed connection cannot escape its policy via stale request options',()=>{
  const intended={...options,connectionId:'one',usageBudget:{limits:[{period:'day',metric:'requests',max:2}]}};
  assert.throws(()=>resolveUsageConnection({llmProfiles:{one:{id:'one',...options,apiKey:'new-key'}}},intended),{code:'BUDGET_CONNECTION'});
  assert.throws(()=>resolveUsageConnection({},intended),{code:'BUDGET_CONNECTION'});
});
test('failed accounting preserves cancellation and keeps later admission closed',()=>fixture({},async home=>{
  const r=beginUsage(options);writeFileSync(join(home,'usage-ledger.json'),'invalid');
  assert.doesNotThrow(()=>r.settle(null,'cancelled'));
  assert.throws(()=>beginUsage(options),{code:'BUDGET_LEDGER'});
}));
test('existing explicit global model rates remain until connection prices override them',()=>fixture({},async home=>{
  const config={llmProfiles:{one:{id:'one',...options}},modelPricing:{'new-model':{input:1,output:2,cached:0.1,cacheWrite:1.25}}};
  writeFileSync(join(home,'config.json'),JSON.stringify(config));
  const receipt=beginUsage(options).settle({input_tokens:100,output_tokens:100});
  assert.ok(Math.abs(receipt.cost-0.0003)<1e-12);assert.equal(receipt.currency,'USD');
}));

test('unregistered unbudgeted compatibility requests remain usable',()=>{
 const resolved=resolveUsageConnection({}, {...options,activeLlmProfileId:'temporary',llmProfiles:{temporary:{...options}}});
 assert.ok(resolved.id.startsWith('api-'));
});
