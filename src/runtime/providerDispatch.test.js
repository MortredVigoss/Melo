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
