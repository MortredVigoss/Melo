import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createCodexResponsesReply, createApiResponsesReply, buildCodexResponsesInput } from '../openai.js';
import { readCodexSseResponse } from './streams.js';
import { createRequestContext } from '../runtime/requestContext.js';
import { runWithRequestContext } from '../runtime/requestScope.js';
import { registerTool, unregisterTool } from '../tools/registryCore.js';
import {runSubAgent} from '../testSupport/directAgentFixture.js';
import {runSkill} from '../testSupport/directAgentFixture.js';

const fn = { type: 'function', name: 'lookup', description: 'Read a fixture', strict: true,
  parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false } };
const call = (id, query) => ({ type: 'function_call', id: 'item-' + id, call_id: id, name: 'lookup', arguments: JSON.stringify({ query }), status: 'completed' });
const reason = { type: 'reasoning', id: 'rs-1', summary: [], encrypted_content: 'opaque-fixture-reasoning' };
const message = text => ({ type: 'message', role: 'assistant', id: 'message-1', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] });
const eventText = events => events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join('');
const response = events => new Response(eventText(events), { headers: { 'content-type': 'text/event-stream' } });
const complete = output => ({ type: 'response.completed', response: { id: 'r-1', model: 'fixture-model', status: 'completed', output } });

test('Responses supports tool-only replies, interleaved argument deltas and terminal canonical items', async () => {
  const events = [
    { type: 'response.output_item.done', output_index: 0, item: reason },
    { type: 'response.output_item.added', output_index: 1, item: { ...call('call-A', ''), arguments: '', status: 'in_progress' } },
    { type: 'response.output_item.added', output_index: 2, item: { ...call('call-B', ''), arguments: '', status: 'in_progress' } },
    { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"query":"中' },
    { type: 'response.function_call_arguments.delta', output_index: 2, delta: '{"query":"B"}' },
    { type: 'response.function_call_arguments.delta', output_index: 1, delta: '国"}' },
    { type: 'response.output_item.done', output_index: 2, item: call('call-B', 'B') },
    { type: 'response.function_call_arguments.done', output_index: 1, arguments: '{"query":"中国"}' },
    { type: 'response.output_item.done', output_index: 1, item: call('call-A', '中国') },
    complete([reason, call('call-A', '中国'), call('call-B', 'B')]),
  ];
  const bytes = new TextEncoder().encode(eventText(events));
  const stream = new ReadableStream({ start(controller) {
    for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
    controller.close();
  } });
  const deltas = [];
  const result = await readCodexSseResponse(new Response(stream), { returnToolResponse: true, onDelta: chunk => deltas.push(chunk) });
  assert.equal(result.text, '');
  assert.deepEqual(result.responseItems, [reason, call('call-A', '中国'), call('call-B', 'B')]);
  assert.deepEqual(deltas, [], 'arguments and encrypted reasoning never enter reply text');
});

test('incomplete or failed function streams never release a callable response', async () => {
  for (const events of [
    [{ type: 'response.output_item.done', output_index: 0, item: call('a', 'x') }],
    [{ type: 'response.incomplete', response: { output: [call('a', 'x')], status: 'incomplete' } }],
    [complete([{ ...call('a', 'x'), status: 'in_progress' }])],
    [{ type: 'response.failed', response: { error: { message: 'fixture failure' } } }],
  ]) {
    let released = 0;
    await assert.rejects(async () => { await readCodexSseResponse(response(events), { returnToolResponse: true }); released++; });
    assert.equal(released, 0);
  }
});

test('what the model says before it searches is no part of its answer, streamed or finished', async () => {
  const said = (phase, text) => ({ type: 'message', phase, content: [{ type: 'output_text', text }] }), deltas = [];
  const before = said('commentary', 'Let me check first.'), answer = said('final_answer', 'It opens at nine.');
  const output = [before, { type: 'web_search_call', id: 's', status: 'completed' }, answer];
  const events = [{ type: 'response.output_item.added', output_index: 0, item: { ...before, content: [] } }, { type: 'response.output_text.delta', output_index: 0, delta: 'Let me check first.' },
    { type: 'response.output_item.added', output_index: 2, item: { ...answer, content: [] } }, { type: 'response.output_text.delta', output_index: 2, delta: 'It opens' }, { type: 'response.output_text.delta', output_index: 2, delta: ' at nine.' }];
  for (const listed of [output, undefined]) {
    deltas.length = 0;
    const sent = listed ? events : [...events, ...output.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item }))];
    const reply = await readCodexSseResponse(response([...sent, { type: 'response.completed', response: { status: 'completed', output: listed, ...(listed ? { output_text: 'Let me check first.It opens at nine.' } : {}) } }]),
      { returnToolResponse: true, onDelta: chunk => deltas.push(chunk.text) });
    assert.equal(reply.text, 'It opens at nine.'); assert.equal(reply.responseItems.length, 3, 'the service gets back all it sent');
    assert.deepEqual(deltas, ['Let me check first.', 'It opens', 'It opens at nine.']);
  }
  // Without an answer of its own, what was said is what there is.
  assert.equal((await readCodexSseResponse(response([{ type: 'response.completed', response: { status: 'completed', output: [before] } }]), { returnToolResponse: true })).text, 'Let me check first.');
});

test('completed item fallback preserves response order when terminal output is omitted', async () => {
  const result = await readCodexSseResponse(response([
    { type: 'response.output_item.done', output_index: 1, item: call('a', 'x') },
    { type: 'response.output_item.done', output_index: 0, item: reason },
    { type: 'response.completed', response: { status: 'completed' } },
  ]), { returnToolResponse: true });
  assert.deepEqual(result.responseItems, [reason, call('a', 'x')]);
});

test('OAuth and public API payloads send native function definitions and replay call outputs unchanged', async t => {
  const home = await mkdtemp(join(tmpdir(), 'melo-functions-payload-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const context = createRequestContext({ home, env: { MELO_MOCK_RESPONSE: '', MELO_DIAGNOSTICS_RECORD: '0' } });
  const messages = [{ role: 'user', content: 'Read fixture' },
    { role: 'assistant', content: '', responseItems: [reason, call('a', 'x')] },
    { role: 'user', content: '', isToolResult: true, functionCallOutputs: [{ type: 'function_call_output', call_id: 'a', output: '{"ok":true,"output":"value"}' }] }];
  await runWithRequestContext(context, async () => {
    for (const invoke of [createCodexResponsesReply, createApiResponsesReply]) {
      let body, url;
      const reply = await invoke({ model: 'gpt-6.1-sol', apiKey: 'fixture-key', baseUrl: invoke === createApiResponsesReply ? 'https://api.openai.com/v1' : 'https://chatgpt.com/backend-api',
        systemPrompt: 'fixture', messages, functionTools: [fn], nativeWebSearchEnabled: false,
        _credentialProvider: async () => ({ loggedIn: true, accountId: 'fixture-account', accessToken: 'fixture-token' }),
        _fetchImpl: async (target, options) => { url = target; body = JSON.parse(options.body); return response([complete([message('done')])]); } });
      assert.equal(reply.text, 'done');
      assert.equal(body.store, false);
      assert.deepEqual(body.tools, [fn]);
      assert.deepEqual(body.input.slice(1), [reason, call('a', 'x'), ...messages[2].functionCallOutputs]);
      assert.ok(body.include.includes('reasoning.encrypted_content'));
      assert.ok(url.endsWith('/responses'));
    }
  });
  assert.deepEqual((await buildCodexResponsesInput(messages)).slice(1), [reason, call('a', 'x'), ...messages[2].functionCallOutputs]);
});

test('sub-agent and skill execute native same-tool batches through real local HTTP and retain every continuation', async t => {
  const home = await mkdtemp(join(tmpdir(), 'melo-functions-loop-'));
  let requests = [], executions = [], toolName = 'fixture_lookup';
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); requests.push({ url: req.url, body });
    const round = requests.length;
    const output = round === 1 ? [reason, { ...call('a', 'A'), name: toolName }, { ...call('b', 'B'), name: toolName }]
      : round === 2 ? [{ ...reason, id: 'rs-2' }, { ...call('c', 'C'), name: toolName }] : [message('done')];
    res.setHeader('content-type', 'text/event-stream'); res.end(eventText([complete(output)]));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  registerTool({ id: toolName, name: 'Fixture', description: 'Read a fixture entry', parametersSchema: fn.parameters,
    requiresPermission: false, isConcurrencySafe: true, run: async args => { executions.push(args.query); return { ok: true, output: args.query }; } });
  t.after(async () => { unregisterTool(toolName); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(home, { recursive: true, force: true }); });
  const config = { authMode: 'api-key', apiProtocol: 'responses', apiKey: 'fixture-key', model: 'fixture-model',
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, activeLlmProfileId: 'fixture' };
  const context = createRequestContext({ home, config, env: { MELO_MOCK_RESPONSE: '', MELO_DIAGNOSTICS_RECORD: '0' } });
  await runWithRequestContext(context, async () => {
    for (const invoke of [runSubAgent, runSkill]) {
      requests = []; executions = [];
      const result = await invoke({ task: 'Look up three fixture entries', config, allowedToolIds: [toolName],
        skill: { id: 'fixture', name: 'Fixture', type: 'executable', maxIterations: 4, toolWhitelist: [toolName] } });
      assert.equal(result.output, 'done'); assert.equal(result.ok, true);
      assert.deepEqual(executions, ['A', 'B', 'C']);
      assert.ok(requests.every(r => r.url === '/v1/responses'));
      assert.equal(requests.length, 3);
      assert.ok(requests.every(r => r.body.tools.length === 1 && r.body.tools[0].name === toolName));
      const input = requests[2].body.input;
      assert.deepEqual(input.filter(i => i.type === 'function_call_output').map(i => i.call_id), ['a', 'b', 'c']);
      assert.deepEqual(input.filter(i => i.type === 'reasoning').map(i => i.id), ['rs-1', 'rs-2']);
      assert.equal(JSON.stringify(requests).includes('<tool_result'), false);
    }
  });
});
test('terminal output replaces streamed items, and malformed output is not omission',async()=>{
  const done={type:'response.output_item.done',output_index:0,item:call('prior','old')};
  const read=event=>readCodexSseResponse(response([{type:'response.output_text.delta',delta:'draft'},done,event]),{returnToolResponse:true});
  for(const output of [null,{},[null],0,...[null,'',false,'failed','incomplete'].map(status=>[call('good','first'),{...call('bad','last'),status}])]){
    await assert.rejects(read(complete(output)),/output|function|completed/i);
  }
  for(const output of [[],[message('superseded')],[call('new','replacement')]]){
    const final=await read(complete(output));
    assert.deepEqual(final.responseItems,output);
  }
  assert.deepEqual((await read(complete(undefined))).responseItems,[done.item]);
  const closed=await readCodexSseResponse(response([
    done,{type:'response.function_call_arguments.done',output_index:0,arguments:'{"query":"replacement"}'},complete(undefined),
  ]),{returnToolResponse:true});
  assert.deepEqual(closed.responseItems,[done.item]);
});

test('a finished output index cannot be reopened and substituted without confirmation',async()=>{
  const original=call('authorized','original');
  const unsealed=call('unsealed','replacement');
  delete unsealed.status;
  const events=[
    {type:'response.output_item.done',output_index:0,item:original},
    {type:'response.output_item.added',output_index:0,item:unsealed},
  ];
  await assert.rejects(readCodexSseResponse(response([...events,complete(undefined)]),{returnToolResponse:true}),/unfinished/);
  const canonical=await readCodexSseResponse(response([...events,complete([original])]),{returnToolResponse:true});
  assert.deepEqual(canonical.responseItems,[original]);
});

test('a second terminal receipt cannot silently change a sealed tool decision',async()=>{
  for(const order of [[[call('e','arg')],[]],[[],[call('l','arg')]]]){
    await assert.rejects(readCodexSseResponse(response([
      {type:'response.output_text.delta',delta:'draft'},...order.map(complete),
    ]),{returnToolResponse:true}),/terminal/i);
  }
});

test('receipt contradictions stop a tool batch, without inspecting fields inside user arguments',async()=>{
  const {assertChatReceipts} = await import('../tools/toolProtocol.js');
  const tool = {id:'action',type:'function',function:{name:'record',arguments:JSON.stringify({error:'data',status:'failed'})}};
  const message = {tool_calls:[tool]};
  const choice = {message,finish_reason:'tool_calls'};
  const valid = {choices:[choice]};
  assert.doesNotThrow(()=>assertChatReceipts(valid));
  for (const field of [{error:{message:'not ok'}},{incomplete_details:{reason:'limit'}},{status:'failed'}]) {
    for (const envelope of [valid,choice,message,tool,tool.function]) {
      Object.assign(envelope,field);
      assert.throws(()=>assertChatReceipts(valid),/conflicting/);
      for (const key of Object.keys(field)) delete envelope[key];
    }
    const done = complete([call('a','query')]);
    for (const envelope of [done.response,done.response.output[0]]) {
      Object.assign(envelope,field);
      await assert.rejects(readCodexSseResponse(response([done]),{returnToolResponse:true}));
      for (const key of Object.keys(field)) delete envelope[key];
    }
  }
});
