import test from 'node:test';
import assert from 'node:assert/strict';
import { runWithRequestContext } from './requestScope.js';
import { createTurnAccess } from './turnAccess.js';
import { scopeProviderPayload, sendModelRequest } from './providerDispatch.js';

test('provider dispatch drops revoked choices across wire formats without mutating cached definitions', () => {
  const input = [{role:'user', content:'original'}];
  const functionTool = {type:'function',function:{name:'calculator'}};
  for (const choice of [{type:'function',function:{name:'web_search'}},{type:'tool',name:'web_search'},'required']) {
    const payload = {tools:[functionTool,{name:'web_search'}],tool_choice:choice};
    const next = scopeProviderPayload(payload,{searchForbidden:true});
    assert.deepEqual(next,{tools:[functionTool]});
    assert.equal(payload.tools.length,2);
    assert.equal(payload.tool_choice,choice);
  }
  const original = {tools:[{type:'web_search_preview'}],input,
    include:['web_search_call.action.sources','reasoning.encrypted_content'],parallel_tool_calls:true,tool_choice:{type:'web_search_preview'}};
  assert.deepEqual(scopeProviderPayload(original,{fetchForbidden:true}),{input,include:['reasoning.encrypted_content']});
  assert.equal(scopeProviderPayload(original,{}),original);
});

test('revocation while recording a prepared payload reaches the actual transport exactly once',async()=>{
  const access = createTurnAccess();
  const sent = [];
  const input = [{role:'user',content:'keep this'}];
  const transport = async (_url,{body}) => sent.push(JSON.parse(body));
  const payload = {tools:[{type:'web_search'},{type:'function',name:'file_read'}],tool_choice:'required', input};
  const pending = runWithRequestContext({requestToolPolicy:access.bind()},() =>
    sendModelRequest(transport,'fixture',{},payload));
  access.restrict({fetchForbidden:true});
  await pending;
  assert.deepEqual(sent,[{tools:[{type:'function',name:'file_read'}],input}]);
  const controller = new AbortController();
  const cancelled = sendModelRequest(transport,'fixture',{signal:controller.signal},payload);
  controller.abort();
  await assert.rejects(cancelled,{name:'AbortError'});
  assert.equal(sent.length,1);
});

test('wire aliases and Anthropic cache copies keep the permissions of the original tool',async()=>{
  const {compileFunctionTool}=await import('../tools/functionSchema.js');
  const {toolDefinitionsForProtocol,withAnthropicToolCache}=await import('../tools/toolProtocol.js');
  const tool={id:'mcp:feed:read',functionName:'friendly',capability:'network',
    description:'Read feed',parametersSchema:{type:'object',properties:{}}};
  for(const protocol of ['responses','chat-completions','anthropic']) {
    const definitions=toolDefinitionsForProtocol([{tool,...compileFunctionTool(tool)}],protocol);
    const tools=protocol==='anthropic'?withAnthropicToolCache(definitions):definitions;
    assert.doesNotMatch(JSON.stringify(tools),/capability|mcp:feed:read/);
    assert.deepEqual(scopeProviderPayload({tools},{fetchForbidden:true}),{},protocol);
    assert.equal(scopeProviderPayload({tools},{}).tools.length,1);
  }
});

test('an accepted supplement holds the final image dispatch through cancellation or fresh limits', async t => {
  const { generateApiImage } = await import('../images/openaiImageEngine.js');
  const { beginSupplements, readSupplements, addSupplement, endSupplements } = await import('../services/chat/supplements.js');
  const { limitsFound } = await import('../testSupport/messageReading.js');
  for (const mode of ['blocked', 'unrelated', 'aborted']) {
    const run = beginSupplements(mode), first = Promise.withResolvers(), last = Promise.withResolvers(), controller = new AbortController();
    t.after(() => endSupplements(mode, run));
    readSupplements(mode, {}, text => text === 'a' ? first.promise : last.promise);
    assert.ok(addSupplement(mode, 'a'));
    let calls = 0;
    const dispatch = runWithRequestContext({ requestToolPolicy: run.access.bind() }, () => generateApiImage({
      prompt: 'sample', signal: controller.signal,
      connection: { apiKey: 'fixture', model: 'fixture', baseUrl: 'https://example.invalid/v1' },
      fetchImpl: async () => { calls++; return new Response('error', { status: 400 }); },
    }));
    const result = dispatch.catch(error => error);
    assert.equal(calls, 0);
    assert.ok(addSupplement(mode, 'b'));
    first.resolve(limitsFound('delete'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 0);
    if (mode === 'aborted') controller.abort();
    else last.resolve(limitsFound(mode === 'blocked' ? 'noNetwork' : 'move'));
    const err = await result;
    if (mode === 'aborted') assert.equal(err.name, 'AbortError');
    else if (mode === 'blocked') assert.equal(err.code, 'REQUEST_TOOL_DENIED');
    else assert.match(err.message, /400/);
    assert.equal(calls, mode === 'unrelated' ? 1 : 0);
    endSupplements(mode, run);
  }
});

test('a reader failure cannot retain hosted search, and an unrelated reading does not remove it', async t => {
  const { beginSupplements, readSupplements, addSupplement, endSupplements } = await import('../services/chat/supplements.js');
  const { limitsFound } = await import('../testSupport/messageReading.js');
  for (const mode of ['failed', 'none', 'allowed']) {
    const run = beginSupplements(mode), sent = [];
    t.after(() => endSupplements(mode, run));
    if (mode !== 'none') readSupplements(mode, {}, async () => {
      if (mode === 'failed') throw new Error('reader unavailable');
      return limitsFound('delete');
    });
    assert.ok(addSupplement(mode, 'amend'));
    const body = { tools: [{ type: 'web_search' }], input: 'keep' };
    await runWithRequestContext({ requestToolPolicy: run.access.bind() }, () =>
      sendModelRequest(async (_, init) => sent.push(JSON.parse(init.body)), 'fixture', {}, body));
    assert.deepEqual(sent, mode === 'allowed' ? [body] : [{ input: 'keep' }]);
    endSupplements(mode, run);
  }
});

test('owner is checked after preparation and at every transport attempt, including retries',async()=>{
  const { bindProviderOwner }=await import('./providerDispatch.js');
  const sent=[],ledger={};
  const run=(id,after,turnEffects=ledger)=>runWithRequestContext({turnEffects},async()=>{
    const check=bindProviderOwner(id,async()=>({loggedIn:true,accountId:after}));
    return sendModelRequest(async()=>sent.push(id),'mock',{}, {}, {},'fixture',check);
  });
  await run('a','a');
  await assert.rejects(run('a','b'),{code:'PROVIDER_ACCOUNT_CHANGED'});
  await assert.rejects(run('b','b'),{code:'PROVIDER_ACCOUNT_CHANGED'});
  await run('b','b',{});
  await assert.rejects(runWithRequestContext({capabilityCurrent:()=>false},()=>sendModelRequest(async()=>sent.push('late'),'mock',{},{})),{code:'REQUEST_TOOL_DENIED'});
  assert.deepEqual(sent,['a','b']);
});
