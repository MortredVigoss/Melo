import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requestAnthropicReply } from './anthropic.js';
import { createCodexResponsesReply, createOpenAICompatibleReply, discoverAvailableModels } from '../openai.js';
import { createRequestContext } from '../runtime/requestContext.js';
import { runWithRequestContext } from '../runtime/requestScope.js';
import { readCapabilityEvidence } from '../runtime/capabilities.js';

test('API-key transport preserves compatible paths and rejects incomplete provider replies', async t => {
  const home = await mkdtemp(join(tmpdir(), 'melo-api-compat-'));
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    requests.push({ path: req.url, key: req.headers.authorization, body });
    res.setHeader('content-type', body?.stream ? 'text/event-stream' : 'application/json');
    if (req.url.endsWith('/models')) { res.end(JSON.stringify({ data: [{ id: 'vendor/model-v1' }] })); return; }
    if (body.model === 'denied') { res.writeHead(401); res.end('{"error":{"message":"Invalid fixture key"}}'); return; }
    if (body.stream) {
      res.write(': heartbeat\r\n\r\n');
      res.write(`data: ${JSON.stringify({ model: 'vendor/model-v1', choices: [{ delta: { content: '你好 API' }, finish_reason: null }] })}\r\n\r\n`);
      if (body.model !== 'truncated' && body.model !== 'done-only') {
        const finish_reason = body.model === 'length' ? 'length' : 'stop';
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason }] })}\n\n`);
      }
      if (body.model !== 'truncated' && body.model !== 'stop-only') res.write('data: [DONE]\n\n');
      res.end(); return;
    }
    res.end(JSON.stringify({ model: 'vendor/model-v1', choices: body.model === 'empty' ? [] : [{ message: { content: '你好 API' }, ...(body.model === 'length' ? { finish_reason: 'length' } : {}) }] }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(home, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const context = createRequestContext({ home, env: { MELO_MOCK_RESPONSE: '', NODE_TEST_CONTEXT: '', MELO_DIAGNOSTICS_RECORD: '1' } });
  const invoke = (model, { stream = false, path = '/v1' } = {}) => runWithRequestContext(context, async () => {
    let receipt; const deltas = [];
    const text = await createOpenAICompatibleReply({ authMode: 'api-key', apiKey: 'fixture-key', baseUrl: base + path,
      model, systemPrompt: 'Test only', messages: [{ role: 'user', content: 'Hello' }],
      ...(stream ? { onDelta: value => deltas.push(value.delta) } : {}), onProviderResponse: value => { receipt = value; } });
    return { text, receipt, deltas };
  });
  await t.test('JSON replies keep model identity and provider-specific base paths', async () => {
    for (const path of ['/api/v3', '/v1beta/openai', '/api/v1']) {
      const answer = await invoke('selected-model', { path });
      assert.equal(answer.text, '你好 API');
      assert.equal(answer.receipt.reportedModel, 'vendor/model-v1');
      assert.equal((await readCapabilityEvidence(home)).model.reportedModel, 'vendor/model-v1');
      assert.equal(requests.at(-1).path, path + '/chat/completions');
      assert.equal(requests.at(-1).key, 'Bearer fixture-key');
      assert.equal(requests.at(-1).body.model, 'selected-model');
    }
  });
  await t.test('empty JSON fails without a successful capability receipt', async () => {
    await assert.rejects(invoke('empty'), /empty|without.*reply/i);
    assert.equal((await readCapabilityEvidence(home)).model.ok, false);
  });
  await t.test('EOF with partial text but no completion event fails', async () => {
    await assert.rejects(invoke('truncated', { stream: true }), /incomplete|before.*complet/i);
    assert.equal((await readCapabilityEvidence(home)).model.ok, false);
  });
  await t.test('token limit termination is not a complete answer', async () => {
    await assert.rejects(invoke('length'), /length|limit/i);
    await assert.rejects(invoke('length', { stream: true }), /length|limit/i);
  });
  await t.test('compatible streams accept stop or DONE and preserve Unicode text', async () => {
    for (const model of ['stop-only', 'done-only', 'normal']) {
      const answer = await invoke(model, { stream: true });
      assert.equal(answer.text, '你好 API'); assert.deepEqual(answer.deltas, ['你好 API']);
      assert.equal(answer.receipt.reportedModel, 'vendor/model-v1');
    }
  });
  await t.test('401 is an error and model discovery retains namespaced IDs', async () => {
    await assert.rejects(invoke('denied'), /401.*Invalid fixture key/);
    const models = await runWithRequestContext(context, () => discoverAvailableModels({ authMode: 'api-key', apiKey: 'fixture-key', baseUrl: base + '/api/v3' }));
    assert.deepEqual(models, ['vendor/model-v1']);
  });
});

for (const apiProtocol of ['anthropic', 'responses', 'chat-completions']) {
  test('live text: ' + apiProtocol + ' emits the first block before the next read and finishes on the provider terminal', async t => {
    const home = await mkdtemp(join(tmpdir(), 'melo-live-text-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const context = createRequestContext({ home, env: { MELO_MOCK_RESPONSE: '', MELO_DIAGNOSTICS_RECORD: '0' } });
    const usage = { input_tokens: 10, output_tokens: 4 };
    // Each group is one network read. The server keeps the body open after
    // the last event, so asking for another chunk is a deterministic failure.
    const chunks = {
      anthropic: [[
        { type: 'message_start', message: { usage: { input_tokens: 10 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: 'private' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'private' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '首' } },
      ], [
        { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '段' } },
        { type: 'content_block_stop', index: 1 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } },
        { type: 'message_stop' },
      ]],
      responses: [[{ type: 'response.output_text.delta', delta: '首' }], [
        { type: 'response.output_text.delta', delta: '段' },
        { type: 'response.completed', response: { status: 'completed', output_text: '定稿', usage } },
      ]],
      'chat-completions': [[{ choices: [{ delta: { content: '首' } }] }], [
        { choices: [{ delta: { content: '段' }, finish_reason: 'stop' }] },
      ], [
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 4 } }, '[DONE]',
      ]],
    }[apiProtocol];
    const deltas = [];
    let usageReceipt, released = false;
    const mock = t.mock.method(globalThis, 'fetch', async (_, options) => {
      const body = JSON.parse(options.body);
      assert.equal(body.stream, true);
      assert.equal(Object.hasOwn(body, 'enableTextStreamingOptimizations'), false);
      if (apiProtocol === 'anthropic') assert.equal(body.system[0].cache_control.type, 'ephemeral');
      let index = 0;
      return new Response(new ReadableStream({
        pull(controller) {
          if (index === 1) assert.deepEqual(deltas, [{ delta: '首', text: '首' }]);
          assert.ok(index < chunks.length, 'terminal event was followed by a read waiting for EOF');
          const block = chunks[index++].map(item => 'data: ' + (typeof item === 'string' ? item : JSON.stringify(item)) + '\r\n\r\n').join('');
          controller.enqueue(new TextEncoder().encode(block));
        },
        cancel() { released = true; },
      }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } });
    });
    const result = await runWithRequestContext(context, () => createOpenAICompatibleReply({
      authMode: 'api-key', apiProtocol, apiKey: 'fixture', baseUrl: 'https://example.invalid/v1',
      model: 'fixture', systemPrompt: 'Stable prefix', messages: [{ role: 'user', content: 'Hello' }],
      enableTextStreamingOptimizations: true, onDelta: row => deltas.push(row),
      onProviderResponse: receipt => { usageReceipt = receipt.usage; },
    }));
    assert.deepEqual(deltas, [{ delta: '首', text: '首' }, { delta: '段', text: '首段' }]);
    assert.equal(result, apiProtocol === 'responses' ? '定稿' : '首段');
    assert.equal(usageReceipt.output, 4);
    assert.equal(mock.mock.calls.length, 1);
    assert.equal(released, true);
  });
}

test('live text: cancelling from the first delta takes precedence over a terminal in the same packet', async t => {
  const home = await mkdtemp(join(tmpdir(), 'melo-text-abort-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const context = createRequestContext({ home, env: { MELO_MOCK_RESPONSE: '', MELO_DIAGNOSTICS_RECORD: '0' } });
  const frames = {
    anthropic: [
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'draft' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } }, { type: 'message_stop' },
    ],
    responses: [
      { type: 'response.output_text.delta', delta: 'draft' },
      { type: 'response.completed', response: { status: 'completed', output_text: 'final' } },
    ],
    'chat-completions': [{ choices: [{ delta: { content: 'draft' } }] }, '[DONE]'],
  };
  const mock = t.mock.method(globalThis, 'fetch', async url => {
    const protocol = new URL(url).pathname.split('/')[1];
    const body = frames[protocol].map(item => 'data: ' + (typeof item === 'string' ? item : JSON.stringify(item)) + '\n\n').join('');
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  });
  for (const apiProtocol of Object.keys(frames)) {
    const controller = new AbortController();
    const receipts = [];
    await assert.rejects(runWithRequestContext(context, () => createOpenAICompatibleReply({
      authMode: 'api-key', apiProtocol, apiKey: 'fixture', baseUrl: 'https://example.invalid/' + apiProtocol + '/v1',
      model: 'fixture', systemPrompt: 'test', messages: [{ role: 'user', content: 'Hello' }], signal: controller.signal,
      enableTextStreamingOptimizations: true, onDelta: () => controller.abort(), onProviderResponse: receipt => receipts.push(receipt.status),
    })), { name:'AbortError' });
    // The current ledger settles even an interrupted billable request.
    assert.deepEqual(receipts, ['cancelled']);
  }
  assert.equal(mock.mock.calls.length, 3, 'no automatic retries');
});

test('live text: Codex OAuth keeps reasoning effort and emits only body text, with no opt-in change to other paths', async t => {
  const home = await mkdtemp(join(tmpdir(), 'melo-text-codex-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const context = createRequestContext({ home, env: { MELO_CODEX_REASONING_EFFORT: 'high', MELO_DIAGNOSTICS_RECORD: '0' } });
  for (const optimized of [false, true]) {
    const deltas = [];
    const opaque = { type: 'reasoning', encrypted_content: 'only-in-tool-context', summary: [] };
    let reads = 0;
    const reply = await runWithRequestContext(context, () => createCodexResponsesReply({
      baseUrl: 'https://chatgpt.com/backend-api', model: 'gpt-6.1-sol', modelCapabilities: {reasoning:true, reasoningEfforts:['high']},
      systemPrompt: 'Stable', messages: [{role:'user',content:'Test'}], functionTools: [],
      nativeWebSearchEnabled:false, nativeImageGenerationEnabled:false, onDelta: chunk => deltas.push(chunk.text),
      ...(optimized ? {enableTextStreamingOptimizations:true} : {}),
      _credentialProvider: async () => ({loggedIn:true,accountId:'fixture',accessToken:'fixture'}),
      _fetchImpl: async (_, options) => {
        const payload = JSON.parse(options.body);
        assert.equal(payload.reasoning.effort, 'high');
        assert.ok(payload.include.includes('reasoning.encrypted_content'));
        const packet = [
          {type:'response.output_text.delta',delta:'draft'},
          {type:'response.completed',response:{status:'completed',output:[opaque],output_text:'final'}},
        ].map(item=>'data: '+JSON.stringify(item)+'\n\n').join('');
        return new Response(new ReadableStream({
          pull(controller) {
            if (++reads === 1) controller.enqueue(new TextEncoder().encode(packet));
            else controller.close();
          },
        }, {highWaterMark:0}));
      },
    }));
    assert.equal(reads, optimized ? 1 : 2);
    assert.deepEqual(deltas, ['draft']);
    assert.deepEqual(reply.responseItems, [opaque]);
    assert.equal(reply.text, 'final');
  }
});

test('live text: Anthropic UTF-8 fragments preserve a start-only block and keep tool arguments private', async () => {
  const seen = [];
  const events = [
    { type:'content_block_start', index:0, content_block:{type:'text',text:'开头🙂'} },
    { type:'content_block_stop', index:0 },
    { type:'content_block_start', index:1, content_block:{type:'tool_use',id:'lookup_1',name:'lookup',input:{}} },
    { type:'content_block_delta', index:1, delta:{type:'input_json_delta',partial_json:'{"query":"private"}'} },
    { type:'content_block_stop', index:1 },
    { type:'message_delta', delta:{stop_reason:'tool_use'},usage:{output_tokens:6} },
    { type:'message_stop' },
  ];
  const bytes = new TextEncoder().encode(events.map(event=>'data: '+JSON.stringify(event)+'\r\n\r\n').join(''));
  const result = await requestAnthropicReply({
    enableTextStreamingOptimizations:true, baseUrl:'https://example.invalid/v1', apiKey:'fixture', model:'fixture',
    systemPrompt:'test', messages:[{role:'user',content:'Hello'}],
    tools:[{name:'lookup',description:'Fixture',input_schema:{type:'object'}}],
    onDelta: row => seen.push(row.text),
    fetchImpl: async () => new Response(new ReadableStream({start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    }}), {headers:{'content-type':'text/event-stream'}}),
  });
  assert.deepEqual(seen,['开头🙂']);
  assert.equal(result.text,'开头🙂');
  assert.deepEqual(result.content,[events[0].content_block,{type:'tool_use',id:'lookup_1',name:'lookup',input:{query:'private'}}]);
});

test('Anthropic argument-free calls preserve their empty object across transport splits', async () => {
  for (const fragments of [[], [''], ['',''], ['{','}']]) {
    const block = { type:'tool_use', id:'no-input', name:'list', input:{} };
    const events = [
      { type:'content_block_start', index:0, content_block:block },
      ...fragments.map(partial_json => ({type:'content_block_delta', index:0, delta:{type:'input_json_delta',partial_json}})),
      { type:'content_block_stop', index:0 },
      { type:'message_delta', delta:{stop_reason:'tool_use'} },
      { type:'message_stop' },
    ];
    const result = await requestAnthropicReply({
      baseUrl:'https://example.invalid/v1', apiKey:'fixture', model:'fixture',
      systemPrompt:'test', messages:[{role:'user',content:'Hello'}],
      tools:[{name:'list',description:'Fixture',input_schema:{type:'object'}}],
      onDelta:()=>{},
      fetchImpl:async()=>new Response(events.map(event=>'data: '+JSON.stringify(event)+'\n\n').join(''),{headers:{'content-type':'text/event-stream'}}),
    });
    assert.deepEqual(result.content,[block]);
  }
});

test('Anthropic conflicts are checked at transport boundaries, not inside user tool arguments',async()=>{
  const call={type:'tool_use',name:'record',id:'t',input:{},error:null};
  const accepted={type:'message',stop_reason:'tool_use',error:null,content:[call]};
  const usage={input_tokens:4,output_tokens:5};
  const receipts=[];
  const read=(reply,stream=false)=>requestAnthropicReply({
    baseUrl:'https://fixture.invalid',apiKey:'fixture',model:'offline',tools:[{name:'record',input_schema:{type:'object'}}],
    messages:[{role:'user',content:'local fixture'}],onModelMetadata:data=>receipts.push(data),
    fetchImpl:async()=>new Response(stream?reply:JSON.stringify(reply),{headers:{'content-type':stream?'text/event-stream':'application/json'}}),
  });
  const data=frame=>'data: '+JSON.stringify(frame)+'\n\n';
  const frames=[{type:'content_block_start',index:0,content_block:call},{type:'content_block_stop',index:0},
    {type:'message_delta',delta:{stop_reason:'tool_use'},usage},{type:'message_stop'}];
  const stream=frames.map(data).join('');
  for(const input of [{},{error:'payload',status:'failed',incomplete_details:{row:2}}]){
    const normal=await read({...accepted,content:[{...call,input}]});
    assert.deepEqual(normal.content[0].input,input);
  }
  assert.deepEqual((await read(stream,true)).content[0].input,{});
  await assert.rejects(read({...accepted,error:{message:'rejected'},usage}));
  assert.equal(receipts.at(-1).responseStatus,'incomplete');
  assert.deepEqual(receipts.at(-1).usage,usage);
  await assert.rejects(read(data({type:'message_start',message:{content:[{...call,error:{message:'rejected'}}]}})+stream,true));
  await assert.rejects(read('event: error\n'+data({type:'ping'})+stream,true));
  await assert.rejects(read(frames.slice(0,-1).map(data).join('')+data({type:'message_stop',message:{error:{type:'rejected'}}}),true));
  assert.equal(receipts.at(-1).responseStatus,'incomplete');
  assert.deepEqual(receipts.at(-1).usage,usage);
});
