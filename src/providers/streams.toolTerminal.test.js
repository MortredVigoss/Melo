import assert from 'node:assert/strict';
import test from 'node:test';
import { readChatCompletionsSseResponse } from './streams.js';
import { parseAssistantResponse } from '../tools/toolProtocol.js';

const chunk=(delta={},finish_reason=null)=>({choices:[{index:0,delta,finish_reason}]});
const fragment=chunk({tool_calls:[{index:0,id:'call_1',type:'function',
  function:{name:'fixture_lookup',arguments:'{"query":"allowed"}'}}]});
const trailer={choices:[],usage:{completion_tokens:12}};
const body=events=>new Response(events.map(e=>'data: '+(e==='[DONE]'?e:JSON.stringify(e))+'\n\n').join(''));
const read=(events,options)=>readChatCompletionsSseResponse(body(events),{returnToolResponse:true,...options});

for(const enableTextStreamingOptimizations of [false,true]){
  const opts={enableTextStreamingOptimizations};
  test('tool calls require a matching terminal before publication, optimized='+enableTextStreamingOptimizations,async()=>{
    for(const events of [[fragment,'[DONE]'], [fragment,chunk({},'stop'),'[DONE]'],
        [fragment,chunk({},'length')], [fragment,chunk({},'tool_calls'),fragment,'[DONE]'],
        [chunk({},'stop'),fragment,chunk({},'tool_calls')], [chunk({},'tool_calls'),'[DONE]']]){
      await assert.rejects(read(events,opts), /incomplete|terminal/i);
    }
    const updates=[];
    const reply=await read([fragment,chunk({},'tool_calls'),trailer,'[DONE]'],
      {...opts, onModelMetadata:m=>updates.push(m)});
    assert.equal(parseAssistantResponse(reply,'chat-completions').toolCalls.length,1);
    assert.deepEqual(updates.at(-1).usage,trailer.usage);
    assert.equal((await read([chunk({content:'Hello'}),'[DONE]'],opts)).text,'Hello');
  });
  test('cancel during text in the same packet prevents tool handoff, optimized='+enableTextStreamingOptimizations,async()=>{
    const ac=new AbortController();
    const result=read([chunk({content:'draft'}),fragment,chunk({},'tool_calls'),'[DONE]'],
      {...opts,signal:ac.signal,onDelta:()=>ac.abort()});
    await assert.rejects(result,{name:'AbortError'});
  });
}

test('a corrupt fragment or conflicting identity cannot be skipped before a terminal',async()=>{
  const late=extra=>chunk({tool_calls:[{index:0,...extra}]});
  for(const next of [late({id:'another_id'}),late({function:{name:'another'}}),
    late({function:{arguments:[]}}),chunk({tool_calls:{}})]){
    await assert.rejects(read([fragment,next,chunk({},'tool_calls')]));
  }
  const malformed = [JSON.stringify(fragment),'{',JSON.stringify(chunk({},'tool_calls'))];
  await assert.rejects(readChatCompletionsSseResponse(
    new Response(malformed.map(s=>'data: '+s+'\n\n').join('')),{returnToolResponse:true}),/Malformed/);
});
