import test from 'node:test';
import assert from 'node:assert/strict';
import { queryBilling,validateBilling } from './providerBilling.js';
const schema={baseUrl:'https://future.example/admin',authHeader:'x-admin',authPrefix:'',capabilities:{costs:{path:'/costs',query:{start:'{{start}}'},rows:'buckets.*.rows.*',next:'next',fields:{amount:'amount',currency:'currency'}},setLimit:{path:'/projects/{{project}}',method:'PATCH',body:{max:'{{amount}}'},fields:{max:'max'}}}};
test('arbitrary management API projects fields only and preserves partial pagination',async()=>{
  let seen;
  const result=await queryBilling({schema,key:'secret',operation:'costs',parameters:{start:3}},{fetcher:async(url,options)=>{seen={url,options};return Response.json({buckets:[{rows:[{amount:4,currency:'EUR',secret:'must not show'}]}],next:'page2'});}});
  assert.equal(seen.url.searchParams.get('start'),'3');assert.equal(seen.options.headers['x-admin'],'secret');assert.equal(seen.options.redirect,'error');
  assert.deepEqual(result.rows,[{amount:4,currency:'EUR'}]);assert.equal(result.partial,true);assert.equal(JSON.stringify(result).includes('secret'),false);
});
test('official mutation requires explicit action, typed amount and encoded project path',async()=>{
  let sent=0;const fetcher=async(url,options)=>{sent++;assert.match(url.href,/projects\/a%2Fb/);assert.deepEqual(JSON.parse(options.body),{max:30});return Response.json({max:30});};
  const request={schema,key:'secret',operation:'setLimit',parameters:{project:'a/b',amount:30}};
  await assert.rejects(queryBilling(request,{fetcher}),/Confirm/);assert.equal(sent,0);
  await queryBilling({...request,confirm:'apply-provider-limit'},{fetcher});assert.equal(sent,1);
});
test('invalid host/header and unsupported capabilities fail before network',async()=>{
  assert.throws(()=>validateBilling({...schema,baseUrl:'http://bad.example'}),/HTTPS/);
  assert.throws(()=>validateBilling({...schema,authPrefix:'x\r\nSecret: y'}),/header/);
  await assert.rejects(queryBilling({schema,key:'secret',operation:'projects'}),/no configured/);
  await assert.rejects(queryBilling({schema,key:'secret',operation:'costs',parameters:{start:3}},{fetcher:async()=>Response.json({key:'secret'},{status:403})}),/HTTP 403/);
});
