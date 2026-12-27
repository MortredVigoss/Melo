import { createRequire } from 'node:module';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { mismatch } from './harness.js';

export const protocolCases = JSON.parse(await readFile(
  new URL('../../shared/protocol/tool-receipt-cases.json',import.meta.url),'utf8'));

export async function observeProtocol({protocol, frames, body}) {
  const require = createRequire(join(process.cwd(),'scripts/contracts/protocol.js'));
  const { requestAnthropicReply }=require('../../src/providers/anthropic.js');
  const { readChatCompletionsSseResponse }=require('../../src/providers/streams.js');
  const { createResponseItemCollector }=require('../../src/providers/responseItems.js');
  const { parseAssistantResponse }=require('../../src/tools/toolProtocol.js');
  const stream = () => new Response(frames.map(e=>'data: '+(typeof e==='string'?e:JSON.stringify(e))+'\n\n').join(''),
    {headers:{'Content-Type':'text/event-stream'}});
  async function decode() {
    if (protocol === 'chat-completions') return readChatCompletionsSseResponse(stream(),{returnToolResponse:true});
    if (protocol === 'anthropic') return requestAnthropicReply({baseUrl:'https://fixture.invalid',model:'fixture',apiKey:'fixture',
      messages:[{role:'user',content:'test'}],tools:[],fetchImpl:async()=>frames?stream():Response.json(body)});
    const collector=createResponseItemCollector();
    for(const event of frames ?? [{type:'response.completed',response:body}]) collector.accept(event);
    return {protocol,responseItems:collector.complete()};
  }
  let calls;
  try { calls=parseAssistantResponse(await decode(),protocol).toolCalls; }
  catch (error) {
    // Refusing a malformed envelope may be an explicit protocol error. A
    // broken adapter, dependency or fixture must never count as a refusal.
    if (error.constructor !== Error || error.code) throw error;
    return {actions:[],rejected:true};
  }
  return {actions:calls.map(call=>JSON.parse(call.arguments || '{}').action ?? 'empty'),rejected:false};
}

export async function checkProtocols(run) {
  for (const fixture of protocolCases) {
    const id = 'wire.'+fixture.id;
    if (!run.selected(id)) continue;
    const observed=await observeProtocol(fixture);
    const expected = fixture.expected;
    const acceptedWithoutActions = ['chat.ordinary','responses.withdrawn'].includes(fixture.id);
    const error = mismatch('dispatch-list',expected,observed.actions) ||
      mismatch('terminal-refusal',!expected.length && !acceptedWithoutActions,observed.rejected);
    run.record(id,error,'protocol',{observed});
  }
}
