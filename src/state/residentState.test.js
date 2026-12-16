import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtemp, rm, readFile, realpath } from 'node:fs/promises';
import { renameSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { invalidateThreadCheckpointCache } from '../memory/checkpointer.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadState, saveState, updateStateAtomically } from './stateStore.js';
import { atomicWriteJson } from '../storage.js';
import { withPerformanceTrace } from '../runtime/performanceTrace.js';

async function fixture(t, chats = 2) {
  const home = await mkdtemp(join(tmpdir(), 'melo-resident-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await updateStateAtomically(s => { s.chats = Array.from({ length: chats }, (_, i) => ({ id: `c${i}`, messages: [
    { id: `m${i}`, role: 'user', content: 'original', createdAt: '2026-01-01T00:00:00.000Z' },
  ] })); }, { home });
  return home;
}

test('reads see a committed revision without waiting for a suspended write', async t => {
  const home = await fixture(t);
  let ready, release;
  const entered = new Promise(r => { ready = r; });
  const barrier = new Promise(r => { release = r; });
  const write = updateStateAtomically(async s => { s.settings.testValue = 'new'; ready(); await barrier; }, { home });
  await entered;
  const read = await Promise.race([loadState({ home }), new Promise((_, reject) => {
    const timer = setTimeout(() => reject(Error('read joined write queue')), 1000); timer.unref();
  })]).finally(release);
  assert.equal(read.settings.testValue, undefined);
  await write;
  assert.equal((await loadState({ home })).settings.testValue, 'new');
});

test('owned snapshots isolate nested mutations and detect edits without timestamp or count changes', async t => {
  const home = await fixture(t);
  const a = await loadState({ home }), b = await loadState({ home });
  a.chats[0].messages[0].content = 'uncommitted';
  assert.equal(b.chats[0].messages[0].content, 'original');
  assert.equal((await loadState({ home })).chats[0].messages[0].content, 'original');
  await saveState(a);
  assert.equal((await loadState({ home })).chats[0].messages[0].content, 'uncommitted');
  await assert.rejects(saveState(b), { code: 'STATE_CONFLICT' });
});

test('64-chat warm reads and settings commits neither hydrate nor copy transcript bodies', async t => {
  const home = await fixture(t, 64);
  const stages = [];
  await withPerformanceTrace({ onTiming: row => stages.push(row.stage) }, async () => {
    const snapshot = await loadState({ home });
    assert.equal(snapshot.chats.length, 64);
    assert.equal(snapshot.chats[63].id, 'c63');
    await updateStateAtomically(s => { s.settings.testSetting = 'saved'; }, { home });
    await loadState({ home });
  });
  for (const name of ['state.manifest.read', 'state.threads.hydrate', 'state.chat.copy', 'state.skills.scan']) {
    assert.equal(stages.filter(stage => stage === name).length, 0, `${name} must not occur`);
  }
});

test('external manifest replacement invalidates the committed cache', async t => {
  const home = await fixture(t);
  const path = join(home, 'desktop/state.json');
  const manifest = JSON.parse(await readFile(path, 'utf8'));
  manifest.settings.externalValue = 'imported'; manifest._revision++;
  await atomicWriteJson(path, manifest);
  assert.equal((await loadState({ home })).settings.externalValue, 'imported');
  await updateStateAtomically(s => { s.settings.nextValue = 'kept'; }, { home });
  assert.equal((await loadState({ home })).settings.externalValue, 'imported');
});

test('a throwing mutator cannot contaminate the resident committed snapshot', async t => {
  const home = await fixture(t);
  await assert.rejects(updateStateAtomically(s => {
    s.chats[0].messages[0].content = 'discarded'; s.settings.contaminated = true; throw Error('abort');
  }, { home }));
  const read = await loadState({ home });
  assert.equal(read.chats[0].messages[0].content, 'original');
  assert.equal(read.settings.contaminated, undefined);
});

test('cold non-selected history expands only on demand and survives settings, editing and later pruning',async t=>{
  const home=await fixture(t,12);
  const {summarizeChat}=await import('./conversation.js');
  const {registerDerivedDispatcher}=await import('./derivedDispatcher.js');
  const unregister=registerDerivedDispatcher(home,()=>{});
  t.after(unregister);
  const threadsDir=join(home,'desktop/threads');
  const manifest=join(home,'desktop/state.json');
  const before=JSON.parse(await readFile(manifest,'utf8'));
  invalidateThreadCheckpointCache(null,{threadsDir});
  const expanded=[];
  await withPerformanceTrace({onTiming:row=>{if(row.stage==='state.transcript.expand')expanded.push(row);}},async()=>{
    const snapshot=await loadState({home});
    assert.equal(snapshot.chats.length,12);
    for (const chat of snapshot.chats) {
      assert.equal(summarizeChat(chat).messageCount,1);
      assert.equal(summarizeChat(chat).preview,'original');
    }
    assert.equal(expanded.length,0);
    await updateStateAtomically(s=>{s.settings.selectedChatId='c8';},{home});
    assert.equal(expanded.length,0,'settings mutation must retain unopened references without expanding them');
    const byId = rows => new Map(rows.map(row=>[row.id,row]));
    assert.deepEqual(byId(JSON.parse(await readFile(manifest,'utf8')).chats),byId(before.chats));
    const lookup = (state,id) => state.chats.find(row=>row.id===id);
    const owned=await loadState({home});
    lookup(owned,'c8').messages[0].content='private';
    assert.equal(expanded.length,1);
    assert.equal(lookup(snapshot,'c8').messages[0].content,'original');
    await updateStateAtomically(s=>{lookup(s,'c8').messages[0].content='committed';},{home});
    await updateStateAtomically(s=>{s.chats=s.chats.filter(c=>c.id!=='c11');},{home});
    assert.equal(lookup(snapshot,'c11').messages[0].content,'original','older snapshots retain their own verified version');
    invalidateThreadCheckpointCache(null,{threadsDir});
    const restored=await loadState({home});
    assert.equal(restored.chats.length,11);
    assert.equal(lookup(restored,'c8').messages[0].content,'committed');
    assert.equal(lookup(restored,'c10').messages[0].content,'original');
  });
});

// Preserve real filesystem I/O and restore the named ESM import even
// if an assertion fails before the end of a test.
function traceManifestStats(t, home, onResult) {
  const path = join(home, 'desktop/state.json');
  const stat = fs.stat;
  const wrapped = t.mock.method(fs, 'stat', async (...args) => {
    const result = await stat(...args);
    if (args[0] === path) await onResult();
    return result;
  });
  t.after(() => { wrapped.mock.restore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
}

test('a same-home burst shares manifest probes but each reader owns its mutable snapshot', async t => {
  const home = await realpath(await fixture(t, 8));
  const threadsDir = join(home, 'desktop/threads');
  let probes = 0;
  traceManifestStats(t, home, () => { probes++; });
  const burst = () => Promise.all(Array.from({length:32}, () => loadState({home})));
  const stages = [];
  invalidateThreadCheckpointCache(null, {threadsDir});
  const cold = await withPerformanceTrace({onTiming: row => stages.push(row.stage)}, burst);
  const coldStats = probes;
  probes = 0;
  const warm = await burst();
  const warmStats = probes;
  t.diagnostic('32 readers ' + JSON.stringify({coldStats,warmStats}));
  assert.equal(stages.filter(stage => stage === 'state.threads.hydrate').length,1);
  assert.equal(stages.filter(stage => stage === 'state.snapshot.copy').length,32);
  assert.equal(new Set([...cold,...warm]).size,64);
  cold[0].settings.privateValue = 'private';
  cold[0].chats[0].messages[0].content = 'private';
  for (const snapshot of [...cold.slice(1),...warm]) {
    assert.equal(snapshot.settings.privateValue,undefined);
    assert.equal(snapshot.chats[0].messages[0].content,'original');
  }
  assert.deepEqual({coldStats,warmStats},{coldStats:2,warmStats:1});
});

test('invalidation after hydration cannot publish an obsolete checkpoint under a new generation', async t => {
  const home = await fixture(t);
  const threadsDir = join(home,'desktop/threads');
  const manifest = JSON.parse(await readFile(join(home,'desktop/state.json'),'utf8'));
  const checkpoint = join(threadsDir,encodeURIComponent(manifest.chats[0].checkpointId)+'.json');
  const backup = checkpoint + '.held';
  let hydrateAttempts = 0;
  invalidateThreadCheckpointCache(null,{threadsDir});
  const results = await withPerformanceTrace({onTiming: row => {
    if (row.stage !== 'state.threads.hydrate' || ++hydrateAttempts !== 1) return;
    renameSync(checkpoint,backup);
    invalidateThreadCheckpointCache(null,{threadsDir});
  }}, () => Promise.allSettled(Array.from({length:8}, () => loadState({home}))));
  t.diagnostic('hydrateAttempts=' + hydrateAttempts);
  assert.ok(results.every(row => row.status === 'rejected' && row.reason.code === 'STATE_CHECKPOINT_MISSING'));
  assert.equal(hydrateAttempts,2);
  await assert.rejects(loadState({home}),{code:'STATE_CHECKPOINT_MISSING'});
  renameSync(backup,checkpoint);
  assert.equal((await loadState({home})).chats[0].messages[0].content,'original');
});

test('persistent checkpoint churn fails boundedly and never runs the queued mutator',async t=>{
  const home=await fixture(t);
  const threadsDir=join(home,'desktop/threads');
  let attempts=0,mutations=0;
  const invalidate = () => invalidateThreadCheckpointCache(null,{threadsDir});
  invalidate();
  await withPerformanceTrace({onTiming:row=>{
    if(row.stage==='state.threads.hydrate'){attempts++;invalidate();}
  }},()=>assert.rejects(updateStateAtomically(()=>{mutations++;},{home}),{code:'STATE_CONFLICT',statusCode:409}));
  assert.equal(attempts,3);
  assert.equal(mutations,0);
  await updateStateAtomically(s=>{s.settings.afterConflict=true;},{home});
  assert.equal((await loadState({home})).settings.afterConflict,true);
});

test('a later reader observing a replaced manifest cannot join an older probe at publication', async t => {
  const home = await realpath(await fixture(t));
  const path = join(home,'desktop/state.json');
  const replacement = JSON.parse(await readFile(path,'utf8'));
  replacement.settings.replaced = true;
  replacement._revision++;
  invalidateThreadCheckpointCache(null,{threadsDir:join(home,'desktop/threads')});
  const ready = Promise.withResolvers(), release = Promise.withResolvers();
  let probes = 0;
  traceManifestStats(t,home,async()=>{
    if (++probes === 2) { ready.resolve(); await release.promise; }
    if (probes === 3) setImmediate(release.resolve);
  });
  const first = loadState({home});
  await ready.promise;
  try {
    await atomicWriteJson(path,replacement);
    assert.equal((await loadState({home})).settings.replaced,true);
  } finally {
    release.resolve();
    await first;
  }
  assert.equal((await loadState({home})).settings.replaced,true);
});
