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
  catch (error) {
    if (fixture.expected.length || ['chat.ordinary','responses.withdrawn'].includes(fixture.id) ||
        error.constructor !== Error) throw error;
  }
  assert.deepEqual(calls.map(call=>JSON.parse(call.arguments || '{}').action ?? 'empty'),fixture.expected);
});

test('an empty closing list preserves hosted search and the answer but withdraws local actions',()=>{
  const collector=createResponseItemCollector();
  const search={type:'web_search_call',id:'hosted',status:'completed'};
  const answer={type:'message',phase:'final_answer',content:[{type:'output_text',text:'sent'}]};
  const call={type:'function_call',call_id:'withdrawn',name:'fixture',arguments:'{}'};
  for(const [output_index,item] of [search,call,answer].entries()) {
    collector.accept({type:'response.output_item.done',output_index,item});
  }
  const response={status:'completed',output:[]};
  collector.accept({type:'response.completed',response});
  assert.deepEqual(collector.closing(response).output,[search,answer]);
  assert.deepEqual(collector.complete(),[search,answer]);
});

test('completion belongs to the item and cannot be borrowed by a later occupant or changed after sealing',()=>{
  const item={type:'function_call',call_id:'a',name:'fixture',arguments:'{}'};
  const done={type:'response.output_item.done',output_index:0,item};
  const terminal={type:'response.completed',response:{status:'completed'}};
  const conflicting=createResponseItemCollector();
  conflicting.accept(done);
  conflicting.accept({...done,type:'response.output_item.added',item:{...item,call_id:'b'}});
  assert.throws(()=>conflicting.accept(terminal),/unfinished/);
  const accepted=createResponseItemCollector();
  accepted.accept(done);
  accepted.accept({type:'response.function_call_arguments.done',output_index:0,arguments:'{"action":"tap"}'});
  accepted.accept(terminal);
  assert.deepEqual(accepted.complete(),[item]);
  assert.throws(()=>accepted.accept(terminal),/second terminal/);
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
