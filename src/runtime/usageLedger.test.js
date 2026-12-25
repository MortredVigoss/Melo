import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync,writeFileSync,readFileSync,rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequestContext } from './requestContext.js';
import { runWithRequestContext } from './requestScope.js';
import { beginUsage,readUsageLedger,resolveUsageConnection,reconcileUsage,connectionUsageWarnings } from './usageLedger.js';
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
test('a request that brings an estimate never leaves its connection blocked by an unknown cost',()=>fixture({limits:[{period:'day',metric:'tokens',max:350}]},async home=>{
  const estimate={input:100,output:50,cached:0,cacheWrite:0,tokens:150},entry=()=>readUsageLedger(home).entries.at(-1);
  const original=globalThis.fetch;globalThis.fetch=async()=>{throw new Error('connection lost');};
  try {await assert.rejects(createOpenAICompatibleReply({...options,usageEstimate:estimate}),/connection lost/);}
  finally {globalThis.fetch=original;}
  assert.deepEqual([entry().status,entry().quantities.tokens,entry().estimated,entry().usageIncomplete],['failed',150,true,undefined]);
  const second=beginUsage(options,{estimate});assert.throws(()=>beginUsage(options,{estimate}),{code:'BUDGET_EXCEEDED'},'it is held while the request runs');
  second.settle({prompt_tokens:20,completion_tokens:5});
  assert.deepEqual([entry().quantities.tokens,entry().estimated],[25,undefined],'a report of the provider counts instead');
  const third=beginUsage(options,{estimate});third.settle({prompt_tokens:20,completion_tokens:5},'cancelled',{},true);
  assert.deepEqual([entry().quantities.tokens,entry().usageIncomplete],[150,undefined]);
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

test('zero caps prevent transport even with zero estimated tokens or cost',async()=>{
  const reserve={input:0,output:0,cached:0,cacheWrite:0,tokens:0,seconds:0,images:0};
  const prices={'*':{meters:[{metric:'input',price:1,per:1000000}]}};
  const original=globalThis.fetch;
  let sent=0;
  globalThis.fetch=async()=>{sent++;throw new Error('must not send');};
  try {
    for(const metric of ['tokens','cost','images','seconds','requests']) {
      await fixture({limits:[{period:'day',metric,max:0}],reserve,prices},async home=>{
        await assert.rejects(createOpenAICompatibleReply(options),{code:'BUDGET_EXCEEDED'});
        assert.equal(readUsageLedger(home).entries.length,0);
      });
    }
    assert.equal(sent,0);
  } finally { globalThis.fetch=original; }
});

test('Anthropic EOF holds the last known lower bound and only a terminal receipt releases the reservation',async()=>{
  for(const mode of ['complete','eof','cancel']) {
    await fixture({limits:[{period:'day',metric:'tokens',max:111}],reserve:{tokens:100}},async home=>{
      const original=globalThis.fetch;
      let sent=0;
      const controller=new AbortController();
      globalThis.fetch=async()=>{
        sent++;
        const events=[
          {type:'message_start',message:{model:options.model,usage:{input_tokens:10,output_tokens:1}}},
          {type:'content_block_delta',delta:{type:'text_delta',text:'example'}},
          {type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:55}},
        ];
        if(mode==='complete')events.push({type:'message_stop'});
        return new Response(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join(''),{headers:{'content-type':'text/event-stream'}});
      };
      try {
        const make=()=>createOpenAICompatibleReply({...options,apiProtocol:'anthropic',signal:controller.signal,onDelta(){},onModelMetadata(meta){
          if(mode==='cancel'&&meta.usage?.output_tokens===55) {controller.abort();controller.signal.throwIfAborted();}
        }});
        if(mode==='complete') assert.equal(await make(),'example');
        else await assert.rejects(make(),mode==='eof'?/提前结束/:{name:'AbortError'});
        const entry=readUsageLedger(home).entries[0];
        assert.equal(entry.status,mode==='complete'?'completed':mode==='cancel'?'cancelled':'failed');
        assert.equal(entry.quantities.tokens,65);
        assert.equal(!!entry.usageIncomplete,mode!=='complete');
        await assert.rejects(createOpenAICompatibleReply(options),{code:mode==='complete'?'BUDGET_EXCEEDED':'BUDGET_UNKNOWN'});
        assert.equal(sent,1);
      } finally {globalThis.fetch=original;}
    });
  }
});

test('incremental admission keeps pending siblings live and invalidates corrections, external edits and local midnight',()=>{
  const policy={timeZone:'Australia/Melbourne',limits:[{metric:'tokens',period:'day',max:30}],reserve:{tokens:10}};
  const now=Date.UTC(2026,11,12,12,59), nextDay=now+120000;
  return fixture(policy,home=>{
    const a=beginUsage(options,{now});
    const receipt=a.settle({input_tokens:2,output_tokens:8});
    receipt.quantities.tokens=0; // A caller cannot mutate the hot ledger.
    const b=beginUsage(options,{now}), c=beginUsage(options,{now});
    assert.throws(()=>beginUsage(options,{now}),{code:'BUDGET_EXCEEDED'});
    c.settle({input_tokens:1,output_tokens:2});
    assert.throws(()=>beginUsage(options,{now}),{code:'BUDGET_EXCEEDED'});
    b.settle({input_tokens:1,output_tokens:1});
    const d=beginUsage(options,{now});
    d.settle({input_tokens:5,output_tokens:5});
    assert.throws(()=>beginUsage(options,{now}),{code:'BUDGET_EXCEEDED'});
    reconcileUsage(home,{connection:'one',policy,id:a.id,confirmed:true,cost:0.5,quantities:{tokens:1}});
    const e=beginUsage(options,{now});
    e.settle({input_tokens:1,output_tokens:1});
    const ledger=readUsageLedger(home);
    ledger.entries[0].quantities.tokens=20;
    writeFileSync(join(home,'usage-ledger.json'),JSON.stringify(ledger));
    assert.throws(()=>beginUsage(options,{now}),{code:'BUDGET_EXCEEDED'});
    const config={llmProfiles:{one:{id:'one',usageBudget:policy}}};
    assert.equal(connectionUsageWarnings(config,home,now)[0].used,37);
    assert.deepEqual(connectionUsageWarnings(config,home,nextDay),[]);
    const f=beginUsage(options,{now:nextDay});
    f.settle({input_tokens:1,output_tokens:1});
    assert.equal(readUsageLedger(home).entries.length,6);
  });
});

test('hot ledger encoding only visits the live tail, preserving Unicode, audit data and reverse settlement', t => fixture({}, home => {
  const path = join(home, 'usage-ledger.json');
  const old = Array.from({ length: 200 }, (_, i) => ({
    id: 'old-' + i, status: 'reconciled', model: '模型 😀 "test"\n]}',
    at: i + 1, connection: 'one', quantities: { tokens: 2 }, cost: 0.1,
    original: { status: 'failed', quantities: {}, cost: null, currency: 'USD' },
  }));
  // A file written by another version might use a different field order and whitespace.
  writeFileSync(path, JSON.stringify({ entries: old, version: 1 }, null, 2));
  const first = beginUsage({ ...options, model: '初次🙂' });
  const stringify = JSON.stringify;
  let historicalRowsEncoded = 0;
  t.mock.method(JSON, 'stringify', (value, ...rest) => {
    const rows = Array.isArray(value) ? value : value?.entries;
    if (Array.isArray(rows) && rows[0]?.id === 'old-0') historicalRowsEncoded += rows.length;
    return stringify(value, ...rest);
  });
  const second = beginUsage(options);
  const third = beginUsage(options);
  const c = third.settle({ input_tokens: 0, output_tokens: 1 });
  const a = first.settle({ input_tokens: 20, output_tokens: 4 });
  const fourth = beginUsage(options);
  const b = second.settle(null, 'cancelled');
  const d = fourth.settle({ input_tokens: 5, output_tokens: 0 });
  assert.equal(readFileSync(path, 'utf8'), stringify({ version: 1, entries: [...old, a, b, c, d] }));
  assert.equal(historicalRowsEncoded, 0);
}));

test('equal-length external edits invalidate both the encoded ledger and the budget totals', () => {
  const policy = { limits: [{ metric: 'tokens', period: 'day', max: 15 }], reserve: { tokens: 5 } };
  return fixture(policy, home => {
    const path = join(home, 'usage-ledger.json');
    beginUsage(options).settle({ input_tokens: 1, output_tokens: 0 });
    const before = readFileSync(path, 'utf8');
    const changed = before.replace('"tokens":1,', '"tokens":9,');
    assert.notEqual(changed, before);
    assert.equal(changed.length, before.length);
    writeFileSync(path, changed);
    const active = beginUsage(options);
    assert.equal(readUsageLedger(home).entries[0].quantities.tokens, 9);
    assert.throws(() => beginUsage(options), { code: 'BUDGET_EXCEEDED' });
    active.settle(null, 'failed');
    assert.throws(() => beginUsage(options), { code: 'BUDGET_UNKNOWN' });
  });
});

test('failed atomic replacement cannot publish an encoded settlement or release the durable hold', t => {
  const policy = { limits: [{ period: 'day', metric: 'tokens', max: 12 }], reserve: { tokens: 10 } };
  return fixture(policy, home => {
    const path = join(home, 'usage-ledger.json');
    beginUsage(options).settle({ input_tokens: 1, output_tokens: 0 });
    const held = beginUsage(options);
    const pending = readFileSync(path, 'utf8');
    const rename = fs.renameSync;
    const wrapped = t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === path) throw Object.assign(new Error('fixture rename failure'), { code: 'EIO' });
      return rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => held.settle({ input_tokens: 1, output_tokens: 0 }), { code: 'BUDGET_LEDGER' });
    } finally {
      wrapped.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(readFileSync(path, 'utf8'), pending);
    assert.equal(fs.readdirSync(home).some(file => file.endsWith('.tmp')), false);
    assert.throws(() => beginUsage(options), { code: 'BUDGET_EXCEEDED' });
    held.settle({ input_tokens: 1, output_tokens: 0 });
    beginUsage(options).settle({ input_tokens: 2, output_tokens: 0 });
    assert.deepEqual(readUsageLedger(home).entries.map(row => row.quantities.tokens), [1, 1, 2]);
  });
});
