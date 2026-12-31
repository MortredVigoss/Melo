import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, appendFile, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pruneLocalTraces, withLoopTrace, traceEvent, traceModelCall, traceProviderPayload, createLoopTrace, readLocalTrace, waitForLoopTraceWrites, currentLoopTrace, traceToolCall, traceToolDispatch } from './loopTrace.js';
async function scratch(t) { const home = await mkdtemp(join(tmpdir(), 'melo-loop-trace-')); t.after(async () => { await waitForLoopTraceWrites(home); await rm(home, { recursive: true, force: true }); }); return home; }
test('real JSONL keeps model inputs, schemas, provider body, receipts and child identity without secrets', async t => {
  const home = await scratch(t); let root;
  await withLoopTrace({ home, runId: 'parent', goal: 'find venue then weather' }, async () => {
    root = currentLoopTrace().root;
    await traceModelCall({ model: 'fixture', systemPrompt: 'Skill body marker', messages: [{ role: 'user', content: 'weather' }], tools: [{ name: 'web_search' }] }, async () => {
      const body = await traceProviderPayload({ model: 'fixture', tools: [{ name: 'web_search' }], input: 'Bearer private-token-string' });
      assert.ok(body.includes('private-token-string')); return { text: 'partial', usage: null };
    });
    await withLoopTrace({ kind: 'skill', runId: 'child', goal: 'search' }, async () => {
      traceEvent('cache.publish', { kind: 'action', verified: true }); return { completion: { outcome: 'blocked' } };
    });
    return { normalizedReply: { completion: { outcome: 'partial' } } };
  });
  await waitForLoopTraceWrites(home);
  const trace = await readLocalTrace(root.directory); assert.equal(trace.complete, true); assert.equal(trace.manifest.status, 'partial');
  assert.equal(trace.events.find(row => row.runId === 'child').parentRunId, 'parent');
  assert.equal(trace.events.filter(row => row.type === 'run.finished').length, 2);
  for (const row of trace.events) if (row.data.contentRef) assert.equal((await readFile(join(root.directory, row.data.contentRef), 'utf8')).includes('private-token-string'), false);
  assert.equal(trace.events.filter(row => row.type === 'model.request.started').length, 1);
});
test('parallel homes and scopes cannot steal each other across awaits', async t => {
  const homes = [await scratch(t), await scratch(t)], dirs = [];
  await Promise.all(homes.map((home, i) => withLoopTrace({ home, runId: 'run-' + i }, async () => { dirs[i] = currentLoopTrace().root.directory; await new Promise(r => setTimeout(r, i ? 1 : 5)); traceEvent('goal.updated', { marker: 'home-' + i }); })));
  await Promise.all(homes.map(waitForLoopTraceWrites));
  for (let i = 0; i < 2; i++) { const raw = await readFile(join(dirs[i], 'events.jsonl'), 'utf8'); assert.ok(raw.includes('home-' + i)); assert.equal(raw.includes('home-' + (1 - i)), false); }
});
test('failed dispatch differs from a refusal and never becomes not_started', async t => {
  const home = await scratch(t); let root;
  await withLoopTrace({ home, runId: 'tools' }, async () => {
    root = currentLoopTrace().root;
    await traceToolCall({ id: 'write' }, {}, { toolCallId: 'write-1' }, async () => { await traceToolDispatch('write'); return { ok: false, code: 'TIMEOUT' }; });
    await traceToolCall({ id: 'write' }, {}, { toolCallId: 'denied-1' }, async () => ({ ok: false, code: 'CAPABILITY_DENIED' }));
  });
  await waitForLoopTraceWrites(home);
  const rows = (await readLocalTrace(root.directory)).events.filter(row => row.type === 'tool.result');
  assert.deepEqual(rows.map(row => row.data.effectState), ['unknown', 'not_started']);
});
test('I/O failure and bounded queue degrade capture without throwing into Agent work', async t => {
  const home = await scratch(t);
  const root = createLoopTrace({ home, runId: 'failure', traceId: 'failure', io: { appendFile: async () => { throw new Error('disk error'); } } });
  root.record({ type: 'run.started' });
  await root.finish({ outcome: 'blocked' }); await root.pending;
  assert.equal(root.manifest.complete, false); assert.ok(root.manifest.problems.includes('io_error'));
  const capped = createLoopTrace({ home, runId: 'capped', traceId: 'capped', limits: { maxQueue: 1 } });
  capped.record({ type: 'run.started' }); capped.record({ type: 'model.response' }); await capped.finish({ outcome: 'unknown' });
  await capped.pending; assert.equal(capped.manifest.complete, false);
});

test('storage quota evicts the oldest completed trace before newer runs and preserves pinned and active runs', async t => {
  const home = await scratch(t);
  const base = join(home, 'traces');
  const now = Date.UTC(2026, 9, 10);
  for (const [name, age, pinned] of [['old', 3, false], ['middle', 2, false], ['new', 1, false], ['keep', 4, true], ['active', 0, false]]) {
    await mkdir(join(base, name), { recursive: true });
    if (name !== 'active') await writeFile(join(base, name, 'manifest.json'), JSON.stringify({
      schemaVersion: 1, traceId: name, pinned, bytes: 10, finishedAt: new Date(now - age * 1000).toISOString(),
    }));
  }
  await pruneLocalTraces(home, { now, limits: { maxRuns: 200, maxBytes: 30, retentionDays: 30 } });
  assert.deepEqual((await readdir(base)).sort(), ['active', 'keep', 'middle', 'new']);
});

test('a slow final append returns within the foreground budget and drains to a single complete manifest', async t => {
  const home = await scratch(t);
  const gate = Promise.withResolvers();
  let appends = 0;
  const root = createLoopTrace({ home, traceId: 'slow-final', limits: { flushMs: 5 }, io: {
    appendFile: async (...args) => { appends++; await gate.promise; return appendFile(...args); },
  } });
  root.record({ type: 'run.started' });
  const first = root.finish({ outcome: 'partial' });
  assert.equal(root.finish({ outcome: 'completed' }), first);
  let draining;
  try {
    const foreground = await first;
    assert.equal(foreground.complete, false);
    assert.ok(foreground.problems.includes('write_pending'));
    assert.equal(root.manifest, null);
    let drained = false;
    draining = waitForLoopTraceWrites(home).then(() => { drained = true; });
    await Promise.resolve();
    assert.equal(drained, false);
  } finally { gate.resolve(); }
  await draining;
  const trace = await readLocalTrace(root.directory);
  assert.equal(trace.complete, true);
  assert.equal(trace.manifest.status, 'partial');
  assert.deepEqual(trace.events.map(row => row.type), ['run.started', 'run.finished']);
  assert.equal(appends, 1);
  assert.deepEqual(await root.finish(), trace.manifest);
});

test('a timed-out pre-dispatch checkpoint stays visible even when its event is eventually written', async t => {
  const home = await scratch(t);
  const gate = Promise.withResolvers();
  const root = createLoopTrace({ home, traceId: 'late-before-dispatch', limits: { flushMs: 5 }, io: {
    appendFile: async (...args) => { await gate.promise; return appendFile(...args); },
  } });
  root.record({ type: 'run.started' });
  try { assert.equal(await root.flush({ beforeDispatch: true }), false); }
  finally { gate.resolve(); }
  await root.finish({ outcome: 'completed' });
  await root.pending;
  const trace = await readLocalTrace(root.directory);
  assert.equal(trace.complete, false);
  assert.deepEqual(trace.manifest.problems, ['write_timeout']);
  assert.equal(trace.manifest.droppedEvents, 0);
});

test('a model signal, a text delta and a wire attempt have independent clocks',async t=>{
  const home=await scratch(t);
  let root;
  await withLoopTrace({home,runId:'timings'},async()=>{
    root=currentLoopTrace().root;
    for(const text of [false,true]) {
      await traceModelCall({purpose:'loop',onDelta(){},onReasoningDelta(){}},async callbacks=>{
        traceEvent('model.transport.started',{attemptId:'example'});
        callbacks.onReasoningDelta({delta:'hidden'});
        await new Promise(resolve=>setTimeout(resolve,6));
        if(text)callbacks.onDelta({text:'visible'});
        return {text:''};
      });
    }
  });
  await waitForLoopTraceWrites(home);
  const {events}=await readLocalTrace(root.directory);
  const [silent,visible]=events.filter(e=>e.type==='model.response').map(e=>e.data);
  assert.equal(silent.firstTextMs,null);
  assert.ok(Number.isFinite(silent.firstEventMs));
  assert.ok(visible.firstTextMs>visible.firstEventMs);
  assert.ok(visible.firstTransportMs>=0&&visible.firstTransportMs<=visible.firstEventMs);
  assert.equal(visible.attempts,1);
  assert.equal(visible.purpose,'loop');
  assert.ok(!JSON.stringify(events).includes('hidden'));
});
