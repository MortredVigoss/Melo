import { formatUsageCost } from './format.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { renderUsageBudget,editUsageBudget,usageBudgetPayload,renderUsageSummary,applyBillingTemplate,announceUsageBudgets } from './usageBudget.js';
test('budget editor preserves other models and accepts decimals, zero caps and empty removal',()=>{
  const draft={model:'future/model',usageBudget:{prices:{old:{meters:[{metric:'seconds',price:3,per:60}]}}}};
  const dom=new JSDOM(renderUsageBudget(draft));
  const edit=(key,value)=>{const input=dom.window.document.querySelector(`[data-budget-field="${key}"]`);input.value=value;assert.equal(editUsageBudget(draft,input),true);};
  edit('limit.day.cost','0');edit('price.input.1000000','0.25');edit('reserve.input','2500');
  assert.equal(draft.usageBudget.limits[0].max,0);assert.equal(draft.usageBudget.prices['future/model'].meters[0].price,0.25);assert.equal(draft.usageBudget.prices.old.meters[0].price,3);
  edit('limit.day.cost','');assert.equal(draft.usageBudget.limits.length,0);
  assert.equal(usageBudgetPayload(draft).reserve.input,2500);dom.window.close();
});
test('provider templates are editable data, warnings deduplicate and missing costs remain unknown',()=>{
  const draft={};applyBillingTemplate(draft,2);draft.billingConnector.baseUrl='https://new.example';
  assert.ok(draft.billingConnector.capabilities.balance);
  let calls=0;const warning={connection:'x',name:'test',day:'2026-12-05',period:'day',metric:'cost',max:10,used:8,unknown:0};
  announceUsageBudgets([warning],()=>calls++);announceUsageBudgets([warning],()=>calls++);assert.equal(calls,1);
  const html=renderUsageSummary({requests:2,unknown:1,currency:'USD',limits:[],totals:{day:{requests:2,estimatedCost:null}}});
  assert.ok(/未知|unknown/i.test(html));assert.ok(!html.includes('0 USD'));
});

test('cost display uses the recorded currency and never relabels another currency as dollars',()=>{
 assert.equal(formatUsageCost({estimatedCost:10,currency:'CNY'}),'10.00000 CNY');
 assert.equal(formatUsageCost({estimatedCost:1,currency:'EUR'}),'1.00000 EUR');
 assert.ok(!formatUsageCost({estimatedCost:1,currency:null}).includes('USD'));
});

test('reconciliation pages list missing meters independently of the recent price log',async()=>{
  const {renderUsageReconcile}=await import('./usageBudget.js');
  const corrections=Array.from({length:55},(_,i)=>({id:'x'+i,model:'m',status:'failed',at:Date.now(),cost:0.01,missing:['tokens']}));
  const dom=new JSDOM(renderUsageReconcile({corrections,recent:[]},'',{page:2,id:'x50'}));
  const find=key=>dom.window.document.querySelector('[data-usage-correction="'+key+'"]');
  assert.equal(find('page').options.length,3);
  assert.equal(find('id').value,'x50');
  assert.equal(find('id').options.length,6);
  assert.match(find('id').textContent,/tokens/);
  dom.window.close();
});
