import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { evaluate } from './index.js';
import { startTurn, advanceTurn } from './turn.js';

const bundle = await readFile(new URL('./dist/agent-core.js', import.meta.url), 'utf8');
const manifest = JSON.parse(await readFile(new URL('./dist/manifest.json', import.meta.url)));
const root = new URL('../../', import.meta.url);
const cases = JSON.parse(await readFile(new URL('./fixtures/conformance.json', import.meta.url)));
const context = vm.createContext({}, { codeGeneration: { strings: false, wasm: false } });
vm.runInContext(bundle, context, { timeout: 1000 });
function bundled(input) {
  context.__request = JSON.stringify(input);
  return JSON.parse(vm.runInContext('MeloAgent.evaluate(__request)', context, { timeout: 250 }));
}
function subset(actual, expected) { if (expected === null || typeof expected !== 'object' || Array.isArray(expected)) { assert.deepEqual(actual, expected); return; } for (const [key, value] of Object.entries(expected)) assert.deepEqual(actual[key], value, key); }

for (const fixture of cases) test('cross-engine contract: ' + fixture.name, () => {
  const native = evaluate(fixture.input), isolated = bundled(fixture.input);
  assert.deepEqual(isolated, native);
  assert.equal(native.ok, fixture.ok);
  subset(native.ok ? native.value : native.error, fixture.expected);
});

test('bundle identity includes every source and iOS packages exactly the same bytes', async () => {
  assert.equal(createHash('sha256').update(bundle).digest('hex'), manifest.sha256);
  const ios = await readFile(new URL('ios/Melo/AgentCore/agent-core.js', root), 'utf8');
  assert.equal(ios, bundle);
  for (const [file, hash] of Object.entries(manifest.sources)) {
    const bytes = await readFile(new URL(file, root));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), hash, file);
  }
});

test('user content cannot execute JavaScript through the JSON bridge', () => {
  const result = bundled({ version: 1, op: 'plan', request: { text: "');globalThis.injected=true;// 中文 😀" } });
  assert.equal(result.ok, true);
  assert.equal(vm.runInContext('typeof injected', context), 'undefined');
  assert.equal(vm.runInContext('typeof process', context), 'undefined');
  assert.equal(vm.runInContext('typeof fetch', context), 'undefined');
});

function turn(limits = {}) { return startTurn({ runId: 'run-a', turnId: 'turn-a', now: 1000, allowedTools: ['read', 'write'], limits }); }
function event(state, type, fields = {}, now = state.lastNow) { return advanceTurn(state, { runId: state.runId, turnId: state.turnId, type, ...fields }, now); }
test('only actual tool batches count; checks, corrective candidates and delivery are free', () => {
  let state = turn({ rounds: 2, finalReport: true });
  const step = (type, fields = {}) => { state = event(state, type, fields); };
  step('request', { kind: 'tools' });
  assert.equal(state.rounds, 0);
  step('feedback');
  step('request', { kind: 'check' });
  step('feedback', { repair: true });
  step('request', { kind: 'tools' });
  assert.equal(state.rounds, 0);
  step('calls', { calls: [{ id: 'read1', name: 'read' }, { id: 'read2', name: 'read' }] });
  assert.equal(state.rounds, 1);
  step('result', { callId: 'read1', ok: true, progressKey: 'first' });
  step('result', { callId: 'read2', ok: true, progressKey: 'second' });
  step('request', { kind: 'tools' });
  step('calls', { calls: [{ id: 'read3', name: 'read' }] });
  step('result', { callId: 'read3', ok: true, progressKey: 'third' });
  assert.equal(state.rounds, 2);
  step('request', { kind: 'check' });
  step('feedback');
  step('request', { kind: 'delivery' });
  assert.equal(state.rounds, 2);
  assert.equal(state.requestMode, 'report');
  let executed = 0;
  step('calls', { calls: [{ id: 'forbidden', name: 'write' }] });
  if (state.status === 'running' && state.permitted.includes('forbidden')) executed++;
  assert.equal(executed, 0);
  assert.equal(state.reason, 'ROUND_LIMIT');
});

test('request kinds fail closed, invalid batches do not consume a tool round', () => {
  assert.throws(() => event(turn(), 'request', { kind: 'unknown' }), { code: 'INVALID_REQUEST_KIND' });
  const state = event(turn(), 'request', { kind: 'tools' });
  assert.throws(() => event(state, 'calls', { calls: [] }), { code: 'INVALID_BATCH' });
  assert.equal(state.rounds, 0);
});

test('of a batch over the limit the first calls are permitted and the others get an answer to act on', () => {
  const limit = turn().limits.callsPerRound;
  const state = event(event(turn(), 'request'), 'calls', { calls: Array.from({ length: limit + 3 }, (_, i) => ({ id: `call-${i}`, name: 'read', arguments: { i }, fingerprint: `read-${i}` })) });
  assert.equal(state.permitted.length, limit);
  assert.equal(state.pending.length, limit + 3);
  assert.equal(state.rejections[`call-${limit}`], 'TOO_MANY_CALLS');
  assert.match(state.rejectionResults[`call-${limit + 2}`].output, new RegExp(`at most ${limit} tool calls`));
});

test('reused ID across rounds and invalid batch are rejected atomically before effects', () => {
  let state = event(turn(), 'request');
  const prior = JSON.stringify(state);
  assert.throws(() => event(state, 'calls', { calls: [{ id: 'one', name: 'write' }, { id: 'one', name: 'read' }] }), { code: 'DUPLICATE_CALL_ID' });
  assert.equal(JSON.stringify(state), prior);
  const mixed = event(state, 'calls', { calls: [{ id: 'one', name: 'read' }, { id: 'two', name: 'not-granted' }] });
  assert.deepEqual(mixed.permitted, ['one']);
  assert.deepEqual(mixed.pending, ['one', 'two']);
  state = event(state, 'calls', { calls: [{ id: 'one', name: 'read' }] });
  assert.throws(() => event(state, 'request'), { code: 'PENDING_EFFECT' });
  assert.throws(() => event(state, 'result', { callId: 'foreign', ok: true }), { code: 'UNKNOWN_RESULT' });
  state = event(state, 'result', { callId: 'one', ok: true });
  state = event(state, 'request');
  assert.throws(() => event(state, 'calls', { calls: [{ id: 'one', name: 'write' }] }), { code: 'DUPLICATE_CALL_ID' });
});
test('cancel and deadline do not allow late tool results or new model requests', () => {
  const state = event(turn(), 'request');
  const cancelled = event(state, 'cancel');
  assert.throws(() => event(cancelled, 'calls', { calls: [{ id: 'late', name: 'write' }] }), { code: 'TURN_CLOSED' });
  assert.equal(event(state, 'complete', {}, state.deadline).reason, 'DEADLINE_EXCEEDED');
  assert.throws(() => advanceTurn(state, { runId: 'foreign', turnId: state.turnId, type: 'cancel' }, state.lastNow), { code: 'TURN_MISMATCH' });
});
test('permanent failure stops after three executions and cannot burn ten model rounds', () => {
  let state = turn();
  for (let index = 0; index < 3; index++) {
    state = event(state, 'request');
    state = event(state, 'calls', { calls: [{ id: `c${index}`, name: 'read' }] });
    state = event(state, 'result', { callId: `c${index}`, ok: false });
  }
  assert.equal(state.recoveryHints?.errors,true);
  assert.equal(state.reason, 'REPEATED_TOOL_FAILURE');
  assert.equal(state.rounds, 3);
  assert.throws(() => event(state, 'request'), { code: 'TURN_CLOSED' });
});
test('a round in which the search of the provider worked is no failed round', () => {
  const failing = searched => { let state = turn();
    for (let index = 0; index < 4 && state.status === 'running'; index++) {
      state = event(state, 'request');
      if (searched) state = event(state, 'hosted-call');
      state = event(state, 'calls', { calls: [{ id: `c${index}`, name: 'read' }] });
      state = event(state, 'result', { callId: `c${index}`, ok: false });
    }
    return [state.status, state.rounds]; };
  assert.deepEqual([failing(true), failing(false)], [['running', 4], ['blocked', 3]]);
});
test('identical successful reads stop, new evidence allows progress, chats remain isolated', () => {
  let state = turn(), independent = turn();
  for (let index = 0; index < 6; index++) {
    state = event(state, 'request');
    state = event(state, 'calls', { calls: [{ id: `c${index}`, name: 'read' }] });
    state = event(state, 'result', { callId: `c${index}`, ok: true, progressKey: 'same-screen' });
  }
  assert.equal(state.recoveryHints?.stagnant,true);
  assert.equal(state.reason, 'NO_PROGRESS');
  assert.equal(independent.rounds, 0);
  assert.equal(independent.status, 'running');
});

test('host deadline extensions replay identically without reviving closed turns',()=>{
 const state=turn({timeoutMs:100});
 const request={version:1,op:'advance',state,event:{type:'extend-deadline',runId:state.runId,turnId:state.turnId,deadline:2000},now:1200};
 const native=evaluate(request);assert.equal(native.ok,true);assert.equal(native.value.deadline,2000);assert.deepEqual(bundled(request),native);
 const closed=event(state,'cancel');
 assert.equal(evaluate({...request,state:closed}).error.code,'TURN_CLOSED');
 assert.equal(evaluate({...request,event:{...request.event,deadline:Infinity}}).error.code,'INVALID_DEADLINE');
});

test('adaptive whole-goal context and a delivery with an open point agree across source and portable engines', () => {
  const both = input => {
    const result = evaluate({version:1,...input});
    assert.deepEqual(bundled({version:1,...input}), result);
    assert.equal(result.ok,true,JSON.stringify(result));
    return result.value;
  };
  const goal = 'Check the time for the event we discussed.';
  const catalog = both({op:'internalRouting',action:'catalog',goal,tools:['fetch_url']});
  const job = both({op:'internalRouting',action:'start',catalog,goal,callId:'contextual',args:{
    role:'research',task:'Read the event schedule for the resolved local date.',scope:'goal',context:'Earlier context identifies the venue and date.',
    benefit:{kind:'specialized_context',reason:'The assigned reader owns the event document while the lead preserves the broader conversation.'}
  }});
  assert.equal(job.deliver,true);
  assert.equal(both({op:'internalRouting',action:'candidate',job,answer:'Starts at 17:00.','status':'observed'}),'Starts at 17:00.');
  let state = both({op:'goal',action:'start',goal});
  const observations = [{id:'previous-date',type:'source',name:'fetch_url',ok:true,executed:true,reading:'extracted',url:'https://example.org/schedule',text:'Previous date: starts at 17:00. The requested date is not listed.'}];
  const written = '17:00 on the previous date.\n[UNCERTAIN: the time on the requested date]';
  state = both({op:'goal',action:'candidate',state,candidate:{reply:written,tools:['fetch_url']},observations});
  assert.equal(state.phase,'finished');
  const reply = both({op:'goal',action:'reply',state,observations,reply:state.candidate,locale:'en'});
  assert.match(reply,/^17:00 on the previous date\.\n\n.*the time on the requested date/s);
  assert.doesNotMatch(reply,/UNCERTAIN/);
});
