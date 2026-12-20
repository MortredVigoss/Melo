import {readFile} from 'node:fs/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
import {requestAnthropicReply} from './anthropic.js';
import {readChatCompletionsSseResponse} from './streams.js';
import {createResponseItemCollector} from './responseItems.js';
import {parseAssistantResponse} from '../tools/toolProtocol.js';

const fixtures = JSON.parse(await readFile(new URL('../../shared/protocol/tool-receipt-cases.json',import.meta.url)));
async function decode({protocol,frames,body}) {
  const stream = () => new Response(frames.map(e=>'data: '+(typeof e==='string'?e:JSON.stringify(e))+'\n\n').join(''),
    {headers:{'Content-Type':'text/event-stream'}});
  if (protocol === 'chat-completions') return readChatCompletionsSseResponse(stream(),{returnToolResponse:true});
  if (protocol === 'anthropic') return requestAnthropicReply({baseUrl:'https://fixture.invalid',model:'fixture',apiKey:'fixture',
    messages:[{role:'user',content:'test'}],tools:[],fetchImpl:async()=>frames?stream():Response.json(body)});
  const collector=createResponseItemCollector();
  for(const event of frames ?? [{type:'response.completed',response:body}]) collector.accept(event);
  return {protocol,responseItems:collector.complete()};
}

for (const fixture of fixtures) test('wire contract '+fixture.id, async()=>{
  let calls=[];
  try { calls=parseAssistantResponse(await decode(fixture),fixture.protocol).toolCalls; }
  catch (error) { if(fixture.expected.length) throw error; }
  assert.deepEqual(calls.map(call=>JSON.parse(call.arguments || '{}').action ?? 'empty'),fixture.expected);
});

test('a completed Responses receipt cannot also report an error, including fallback output',async()=>{
  const item={type:'function_call',call_id:'first',name:'fixture',arguments:'{}'};
  for (const output of [undefined,[item]]) for (const site of ['outer','response','none']) {
    const collector=createResponseItemCollector();
    collector.accept({type:'response.output_item.done',output_index:0,item});
    const response={status:'completed',error:site==='response'?{message:'failed'}:null};
    if (output) response.output=output;
    const receipt={type:'response.completed',response,error:site==='outer'?{code:'failed'}:null};
    if (site==='none') {
      collector.accept(receipt);
      assert.deepEqual(collector.complete(),[item]);
    } else assert.throws(()=>collector.accept(receipt),/error|incomplete/i);
  }
});
