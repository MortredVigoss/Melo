import test from 'node:test';
import assert from 'node:assert/strict';
import { withModelRetry } from './modelRetry.js';
import { emptyFailure, httpFailure, requestFailure, streamFailure } from '../providers/requestFailure.js';

const overloaded = () => httpFailure('overloaded', { status: 503, headers: new Headers() });
const pause = async () => {};

test('what a broken attempt had shown is taken back before the next one', async () => {
  const shown = [], events = [];
  let attempts = 0;
  const send = withModelRetry(async options => {
    assert.equal(options.retryFailed, false, 'the layer below does not repeat it as well');
    assert.equal(options.retryAttempt, attempts);
    if (attempts++) { options.onDelta({ delta: '完整', text: '完整' }); return '完整'; }
    options.onExecutionEvent({ id: 'search', status: 'running' });
    options.onDelta({ delta: '半', text: '半' });
    const error = streamFailure('broke off');
    assert.equal(options.willRetry(error), true);
    throw error;
  }, { pause });
  assert.equal(await send({ onDelta: chunk => shown.push(chunk), onExecutionEvent: event => events.push(event.status) }), '完整');
  assert.deepEqual(shown, [{ delta: '半', text: '半' }, { delta: '', text: '', restart: true }, { delta: '完整', text: '完整' }]);
  assert.deepEqual(events, ['running', 'interrupted']);
});

test('it stops after the last attempt, on a final answer, for a stop, and where a caller must not wait', async () => {
  const count = async (failure, options = {}, host = {}) => {
    let attempts = 0;
    await assert.rejects(withModelRetry(async () => { attempts++; throw failure(); }, { pause, ...host })(options));
    return attempts;
  };
  assert.equal(await count(overloaded), 3);
  assert.equal(await count(() => emptyFailure('nothing')), 3);
  assert.equal(await count(() => httpFailure('no quota', { status: 429, headers: new Headers() }, { error: { code: 'insufficient_quota' } })), 1);
  assert.equal(await count(() => new Error('a fault of our own')), 1);
  assert.equal(await count(overloaded, { retryFailed: false }), 1);
  assert.equal(await count(overloaded, {}, { remainingMs: () => 1000 }), 1);
  assert.equal(await count(overloaded, {}, { applies: () => false }), 1);
  const stopped = new AbortController(); stopped.abort(new Error('stop'));
  assert.equal(await count(overloaded, { signal: stopped.signal }), 1);
});

test('a limit that stops the next attempt does not hide what went wrong', async () => {
  for (const code of ['BUDGET_EXCEEDED', 'BUDGET_EXHAUSTED']) {
    let attempts = 0;
    await assert.rejects(withModelRetry(async () => { throw attempts++ ? Object.assign(new Error('limit'), { code }) : overloaded(); }, { pause })({}), /overloaded/);
  }
  await assert.rejects(withModelRetry(async () => { throw Object.assign(new Error('limit'), { code: 'BUDGET_EXHAUSTED' }); }, { pause })({}), /limit/);
});

test('a stop while waiting for the next attempt ends it', async () => {
  const stop = new AbortController();
  let attempts = 0;
  const pending = withModelRetry(async () => { attempts++; setTimeout(() => stop.abort(new Error('stopped')), 10); throw overloaded(); })({ signal: stop.signal });
  await assert.rejects(pending, /stopped/);
  assert.equal(attempts, 1);
});

test('the facts of a failure come from the transport, not from its message', () => {
  assert.deepEqual(httpFailure('x', { status: 429, headers: new Headers({ 'retry-after': '3' }) }, { error: { code: 'rate_limit_exceeded', type: 'requests' } }).failure,
    { kind: 'http', status: 429, codes: ['rate_limit_exceeded', 'requests'], retryAfterMs: 3000 });
  assert.equal(streamFailure('x', { error: { code: 502 } }).failure.status, 502, 'a gateway reports the status inside the stream');
  assert.deepEqual(requestFailure(new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'ECONNRESET' }) })), { kind: 'network', codes: ['ECONNRESET'] });
  assert.equal(requestFailure(new TypeError('terminated', { cause: Object.assign(new Error('x'), { code: 'UND_ERR_BODY_TIMEOUT' }) })).kind, 'stalled');
  assert.equal(requestFailure(new DOMException('x', 'AbortError')), null);
  assert.equal(requestFailure(new Error('overloaded 503')), null);
});

test('when the usage limits refuse another attempt, the failure of the service is what is reported', async () => {
  const refused = Object.assign(new Error('unknown usage'), { code: 'BUDGET_UNKNOWN' });
  let attempts = 0;
  await assert.rejects(withModelRetry(async () => { throw attempts++ ? refused : overloaded(); }, { pause })({}), /overloaded/);
  assert.equal(attempts, 2);
  await assert.rejects(withModelRetry(async () => { throw refused; }, { pause })({}), refused, 'a first request that is refused says so');
});

async function recordedAttempts(t, transport, action) {
  const { mkdtemp, rm, readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createOpenAICompatibleReply } = await import('../openai.js');
  const { createRequestContext } = await import('./requestContext.js');
  const { runWithRequestContext } = await import('./requestScope.js');
  const { currentLoopTrace, withLoopTrace, readLocalTrace, waitForLoopTraceWrites } = await import('./loopTrace.js');
  const home = await mkdtemp(join(tmpdir(), 'melo-attempts-'));
  const original = globalThis.fetch;
  t.after(async () => {
    globalThis.fetch=original;
    await waitForLoopTraceWrites(home);
    await rm(home,{recursive:true,force:true});
  });
  const receipts=[];
  let calls=0, directory;
  globalThis.fetch=(url,init)=>{
    assert.doesNotMatch(init.body,/attemptId|reservationId/);
    return transport(++calls,init);
  };
  const context=createRequestContext({home,env:{MELO_HOME:home,MELO_MOCK_RESPONSE:'',MELO_TEST_MODE:'1'}});
  const options={authMode:'local',model:'fixture',baseUrl:'http://example.invalid/v1',
    systemPrompt:'test',messages:[{role:'user',content:'hello'}],onProviderResponse:r=>receipts.push(r)};
  await runWithRequestContext(context,()=>withLoopTrace({home,runId:'isolated'},async()=>{
    directory=currentLoopTrace().root.directory;
    await action(createOpenAICompatibleReply, options);
  }));
  await waitForLoopTraceWrites(home);
  const trace=await readLocalTrace(directory);
  assert.equal(trace.complete,true);
  const starts=trace.events.filter(event=>event.type==='model.transport.started');
  const terminals=trace.events.filter(event=>event.type==='model.provider.receipt');
  assert.equal(starts.length,calls);
  assert.equal(terminals.length,calls);
  assert.equal(receipts.length,calls);
  assert.equal(new Set(receipts.map(r=>r.attemptId)).size,calls);
  for (const event of terminals) {
    const receipt=JSON.parse(await readFile(join(directory,event.data.contentRef),'utf8'));
    assert.equal(event.data.source,'provider-adapter');
    assert.ok(event.data.attemptId && starts.some(start=>start.data.attemptId===event.data.attemptId));
    assert.equal(receipt.attemptId,event.data.attemptId);
    assert.deepEqual(receipt,receipts.find(row=>row.attemptId===event.data.attemptId));
  }
  return receipts;
}

test('a failed empty Responses turn retains its actual usage in a single terminal receipt',async t=>{
  const frame={type:'response.completed',response:{model:'fixture',status:'completed',output:[],
    usage:{input_tokens:3825,output_tokens:4,input_tokens_details:{cached_tokens:512}}}};
  const receipts=await recordedAttempts(t,()=>new Response('data: '+JSON.stringify(frame)+'\n\n',{headers:{'Content-Type':'text/event-stream'}}),
    (send,options)=>assert.rejects(send({...options,apiProtocol:'responses',retryFailed:false})));
  assert.equal(receipts.length,1);
  assert.equal(receipts[0].status,'failed');
  assert.deepEqual(receipts[0].usage,{input:3825,output:4,cached:512,cacheWrite:0});
});

test('a cancelled attempt without usage stays unknown; an undelivered local refusal emits nothing',async t=>{
  const controller=new AbortController();
  const receipts=await recordedAttempts(t,()=>{
    controller.abort();
    throw controller.signal.reason;
  },async (send,options)=>{
    await assert.rejects(send({...options,baseUrl:'',retryFailed:false}));
    await assert.rejects(send({...options,signal:controller.signal}));
  });
  assert.equal(receipts.length,1);
  assert.equal(receipts[0].status,'cancelled');
  assert.equal(receipts[0].usage,null);
});

test('a delivery retry after a 503 has its own claim and its own wire receipt',async t=>{
  const { budgetedMemberReply }=await import('./memberReply.js');
  const { createRunBudget,reserveDelivery }=await import('./runBudget.js');
  const pool=reserveDelivery(createRunBudget());
  const receipts=await recordedAttempts(t,n=>n===1 ? new Response('service unavailable',{status:503}) :
    Response.json({model:'fixture',choices:[{finish_reason:'stop',message:{content:'ok'}}],usage:{prompt_tokens:31,completion_tokens:4}}),
    async(send,options)=>{assert.equal(await budgetedMemberReply(send,pool)({...options,budgetPhase:'delivery'}),'ok');});
  assert.deepEqual(receipts.map(r=>r.status),['failed','completed']);
  assert.equal(receipts[0].usage,null);
  assert.equal(receipts[1].usage.input,31);
  assert.notEqual(receipts[0].reservationId,receipts[1].reservationId);
  assert.ok(receipts.every(r=>pool.modelClaims[r.reservationId]?.receipt));
  assert.equal(pool.used.providerCalls,2);
  assert.equal(pool.used.inputTokens,31);
  assert.equal(pool.pendingInput,0);
});
