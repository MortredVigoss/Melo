import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadState, updateStateAtomically, persistStateAtomically } from './stateStore.js';
import { invalidateThreadCheckpointCache } from '../memory/checkpointer.js';
import { atomicWriteJson } from '../storage.js';

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'melo-checkpoint-commit-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await updateStateAtomically(s => {
    s.chats = [{ id: 'kept', title: 'Committed chat', mode: 'chat', messages: [
      { id: 'original', role: 'user', content: 'Committed message', createdAt: '2026-01-01T00:00:00.000Z' },
    ] }];
  }, { home });
  return { home, stateFilePath: join(home, 'desktop/state.json'), threadsDir: join(home, 'desktop/threads'), storePath: join(home, 'desktop/store.sqlite') };
}

test('failure before manifest commit leaves the old transcript intact and the next commit collects staged files', async t => {
  const ctx = await fixture(t);
  const committed = await readFile(ctx.stateFilePath, 'utf8');
  const candidate = await loadState({ home: ctx.home });
  candidate.chats[0].messages.push({ id: 'uncommitted', role: 'assistant', content: 'Must remain invisible' });
  await assert.rejects(persistStateAtomically(candidate, { ctx, _writeState: async () => {
    throw Object.assign(new Error('Injected manifest write failure'), { code: 'EIO' });
  } }), { code: 'EIO' });
  invalidateThreadCheckpointCache(null, { threadsDir: ctx.threadsDir });
  assert.equal(await readFile(ctx.stateFilePath, 'utf8'), committed);
  assert.deepEqual((await loadState({ home: ctx.home })).chats[0].messages.map(m => m.id), ['original']);
  assert.equal((await readdir(ctx.threadsDir)).length, 2, 'old and staged versions coexist before commit');
  await updateStateAtomically(s => { s.settings.afterFailure = true; }, { home: ctx.home });
  assert.equal((await readdir(ctx.threadsDir)).length, 1);
});

test('settings-only commits reuse checkpoints and a no-op leaves the manifest untouched', async t => {
  const ctx = await fixture(t);
  const checkpoint = (await readdir(ctx.threadsDir))[0];
  const path = join(ctx.threadsDir, checkpoint);
  const before = (await stat(path)).mtimeMs;
  await updateStateAtomically(s => { s.settings.selectionOnly = 1; }, { home: ctx.home });
  assert.deepEqual(await readdir(ctx.threadsDir), [checkpoint]);
  assert.equal((await stat(path)).mtimeMs, before);
  const manifestTime = (await stat(ctx.stateFilePath)).mtimeMs;
  await updateStateAtomically(() => {}, { home: ctx.home });
  assert.equal((await stat(ctx.stateFilePath)).mtimeMs, manifestTime);
});

test('a failed derived index never rolls back a committed message', async t => {
  const ctx = await fixture(t);
  // Force SQLite open failure using a directory in its place.
  await rm(ctx.storePath, { force: true });
  await mkdir(ctx.storePath);
  await updateStateAtomically(s => {
    s.chats[0].messages.push({ id: 'index-unavailable', role: 'assistant', content: 'Persist despite index failure' });
  }, { home: ctx.home });
  invalidateThreadCheckpointCache(null, { threadsDir: ctx.threadsDir });
  assert.ok((await loadState({ home: ctx.home })).chats[0].messages.some(m => m.id === 'index-unavailable'));
});

test('a missing committed checkpoint is reported instead of silently returning an empty chat', async t => {
  const ctx = await fixture(t);
  const files = await readdir(ctx.threadsDir);
  await rm(join(ctx.threadsDir, files[0]));
  invalidateThreadCheckpointCache(null, { threadsDir: ctx.threadsDir });
  await assert.rejects(loadState({ home: ctx.home }), { code: 'STATE_CHECKPOINT_MISSING' });
});

test('legacy inline messages migrate with an intact original backup before publishing versioned checkpoints', async t => {
  const home = await mkdtemp(join(tmpdir(), 'melo-storage-migration-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, 'desktop/state.json');
  await atomicWriteJson(path, { chats: [{ id: 'legacy', messages: [{ id: 'legacy-message', role: 'user', content: 'Keep original data' }] }] });
  const original = await readFile(path, 'utf8');
  await updateStateAtomically(s => { s.settings.migrated = true; }, { home });
  assert.equal(await readFile(join(home, 'desktop/backups/before-checkpoint-v2/state.json'), 'utf8'), original);
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(saved._storageFormat, 3);
  assert.ok(saved.chats[0].checkpointId);
  invalidateThreadCheckpointCache(null, { threadsDir: join(home, 'desktop/threads') });
  assert.equal((await loadState({ home })).chats[0].messages[0].id, 'legacy-message');
});

test('missing, malformed or detached manifests never authorize checkpoint cleanup', async t => {
  for (const fault of ['missing', 'no chat array', 'empty replacement', 'missing reference', 'detached reference', 'wrong digest']) {
    const ctx = await fixture(t);
    const raw = await readFile(ctx.stateFilePath, 'utf8');
    const parsed = JSON.parse(raw);
    const names = await readdir(ctx.threadsDir);
    const cp = join(ctx.threadsDir, names[0]);
    const original = await readFile(cp);
    if (fault === 'missing') await rm(ctx.stateFilePath);
    else {
      if (fault === 'no chat array') delete parsed.chats;
      if (fault === 'empty replacement') parsed.chats = [];
      if (fault === 'missing reference') delete parsed.chats[0].checkpointId;
      if (fault === 'detached reference') parsed.chats[0].checkpointId = null;
      if (fault === 'wrong digest') parsed._chatIndexHash = '0'.repeat(64);
      await atomicWriteJson(ctx.stateFilePath, parsed);
    }
    let mutations = 0;
    await assert.rejects(updateStateAtomically(() => { mutations++; }, {home:ctx.home}), {code:'STATE_MANIFEST_INVALID'}, fault);
    assert.equal(mutations, 0);
    assert.deepEqual(await readdir(ctx.threadsDir), names);
    assert.deepEqual(await readFile(cp), original);
    if (fault === 'missing') await assert.rejects(stat(ctx.stateFilePath), {code:'ENOENT'});
  }
});

test('checkpoint version, identity, body and hash must match before hydration or a warm write', async t => {
  for (const fault of ['messages', 'identity', 'version', 'edited', 'warm edit']) {
    const ctx = await fixture(t);
    const raw = await readFile(ctx.stateFilePath);
    const cp = join(ctx.threadsDir, (await readdir(ctx.threadsDir))[0]);
    const data = JSON.parse(await readFile(cp));
    if (fault === 'messages') delete data.messages;
    if (fault === 'identity') data.threadId = 'other';
    if (fault === 'version') data.version++;
    if (fault.includes('edit')) data.messages[0].content = 'same length?';
    await atomicWriteJson(cp, data);
    if (fault !== 'warm edit') invalidateThreadCheckpointCache(null,{threadsDir:ctx.threadsDir});
    await assert.rejects(updateStateAtomically(state => { state.settings.changed = true; }, {home:ctx.home}), {code:'STATE_CHECKPOINT_INVALID'}, fault);
    assert.deepEqual(await readFile(ctx.stateFilePath), raw);
    assert.deepEqual(JSON.parse(await readFile(cp)), data);
  }
});

test('one validated predecessor survives corruption, repair and two cold reads; explicit deletion retires it', async t => {
  const ctx = await fixture(t);
  const { home, stateFilePath, threadsDir } = ctx;
  const previousPath = join(home,'desktop/backups/previous-state.json');
  await updateStateAtomically(state => {
    state.chats[0].messages[0].attachments = [{id:'img',kind:'image',url:'/api/media/attachments/img.png',storage:'file',mimeType:'image/png'}];
  }, {home});
  const old = JSON.parse(await readFile(stateFilePath));
  await updateStateAtomically(state => {state.chats[0].messages.push({id:'next',role:'assistant',content:'second'});}, {home});
  assert.deepEqual(JSON.parse(await readFile(previousPath)),old);
  const predecessor = join(threadsDir, old.chats[0].checkpointId+'.json');
  const previousBytes = await readFile(predecessor);
  await rm(stateFilePath);
  await assert.rejects(updateStateAtomically(()=>{}, {home}),{code:'STATE_MANIFEST_INVALID'});
  assert.deepEqual(await readFile(predecessor),previousBytes);
  // Recovery is an explicit operation outside the normal launch/commit path.
  await atomicWriteJson(stateFilePath,JSON.parse(await readFile(previousPath)));
  for (let i=0;i<2;i++) {
    invalidateThreadCheckpointCache(null,{threadsDir});
    const state = await loadState({home});
    assert.equal(state.chats[0].messages.length,1);
    assert.equal(state.chats[0].messages[0].content,'Committed message');
    assert.equal(state.chats[0].messages[0].attachments[0].id,'img');
  }
  await updateStateAtomically(state => {state.chats=[];}, {home});
  assert.deepEqual(await readdir(threadsDir),[]);
  await assert.rejects(stat(previousPath),{code:'ENOENT'});
  invalidateThreadCheckpointCache(null,{threadsDir});
  assert.equal((await loadState({home})).chats.length,0);
});

test('legacy or invalid manifest replacements cannot claim unrelated existing history',async t=>{
  const ctx=await fixture(t);
  const files=await readdir(ctx.threadsDir);
  const path=join(ctx.threadsDir,files[0]);
  const original=await readFile(path);
  for (const replacement of [
    {chats:[]},{_storageFormat:1,chats:[]},{_storageFormat:1,chats:[{id:'other',messages:[]}]},
    {chats:[{id:'kept',messages:[{id:'another',content:'other'}]}]},
    {chats:[{id:files[0].slice(0,-5)}]}, {_storageFormat:null,chats:[]},
    {_storageFormat:-1,chats:[]},{_storageFormat:0,chats:[]},{_storageFormat:true,chats:[]},
    {_storageFormat:'3',chats:[]},{_storageFormat:3,_revision:-1,chats:[]},
    {chats:null},{chats:[null]},{chats:[{id:'a',messages:{}}]},{chats:[{id:'a'},{id:'a'}]},
  ]) {
    await atomicWriteJson(ctx.stateFilePath,replacement);
    let mutations=0;
    await assert.rejects(updateStateAtomically(s=>{mutations++;s.settings.edited=true;},{home:ctx.home}),{code:'STATE_MANIFEST_INVALID'});
    assert.equal(mutations,0);
    assert.deepEqual(await readFile(path),original);
    assert.deepEqual(JSON.parse(await readFile(ctx.stateFilePath)),replacement);
  }
});

test('v1 sidecar migration only accepts files belonging to the same conversation',async t=>{
  const home=await mkdtemp(join(tmpdir(),'melo-v1-sidecar-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const threadsDir=join(home,'desktop/threads'),path=join(threadsDir,'legacy.json');
  await atomicWriteJson(join(home,'desktop/state.json'),{_storageFormat:1,chats:[{id:'legacy',messages:[]}]});
  await atomicWriteJson(path,{threadId:'legacy',messages:[{id:'message',role:'user',content:'original'}]});
  const orphan=join(threadsDir,'orphan.json');
  await atomicWriteJson(orphan,{threadId:'orphan',messages:[{id:'other',role:'user',content:'recoverable'}]});
  await assert.rejects(updateStateAtomically(()=>{},{home}),{code:'STATE_MANIFEST_INVALID'});
  assert.equal(JSON.parse(await readFile(orphan)).messages[0].content,'recoverable');
  await rm(orphan);
  await updateStateAtomically(()=>{},{home});
  invalidateThreadCheckpointCache(null,{threadsDir});
  assert.equal((await loadState({home})).chats[0].messages[0].content,'original');
});

async function unindexedWorkspace(t, chats) {
  const home = await mkdtemp(join(tmpdir(), 'melo-unindexed-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const ctx = { home, stateFilePath: join(home, 'desktop/state.json'), threadsDir: join(home, 'desktop/threads'), storePath: join(home, 'desktop/store.sqlite') };
  await mkdir(ctx.threadsDir, { recursive: true });
  await atomicWriteJson(ctx.stateFilePath, { _storageFormat: 3, _revision: 7, chats });
  return ctx;
}

for (const stageMessages of [false, true]) {
  test('pre-index V3 cold load and retry after EIO, staged messages = ' + stageMessages, async t => {
    const ctx = await unindexedWorkspace(t, stageMessages ? [{ id:'empty', checkpointId:null }] : []);
    const original = await readFile(ctx.stateFilePath, 'utf8');
    for (let attempt = 0; attempt < 2; attempt++) {
      const state = await loadState({ home: ctx.home });
      if (stageMessages) state.chats.find(c => c.id === 'empty').messages.push({ id:'draft-' + attempt, role:'user', content:'not committed' });
      await assert.rejects(persistStateAtomically(state, { ctx, _writeState: async () => {
        throw Object.assign(new Error('manifest commit failed'), { code: 'EIO' });
      } }), { code: 'EIO' });
      invalidateThreadCheckpointCache(null, ctx);
      assert.equal(await readFile(ctx.stateFilePath, 'utf8'), original);
      const cold = await loadState({ home: ctx.home });
      assert.equal(cold._revision, 7);
      assert.ok(cold.chats.every(chat => !chat.messages.length));
    }
    await updateStateAtomically(state => { state.settings.savedAfterRetry = true; }, { home: ctx.home });
    invalidateThreadCheckpointCache(null, ctx);
    assert.equal((await loadState({ home: ctx.home }))._revision, 8);
    assert.deepEqual(await readdir(ctx.threadsDir), []);
  });
}

test('an interrupted migration cannot authorize foreign history or a different manifest', async t => {
  const ctx = await unindexedWorkspace(t, [{ id:'empty', checkpointId:null }]);
  const state = await loadState({ home:ctx.home });
  state.chats[0].messages.push({ id:'draft', role:'user', content:'not committed' });
  await assert.rejects(persistStateAtomically(state, { ctx, _writeState: async () => { throw new Error('stop'); } }), /stop/);
  const foreign = join(ctx.threadsDir, 'foreign--' + 'a'.repeat(64) + '.json');
  await atomicWriteJson(foreign, { messages: ['unrelated'] });
  const before = await readFile(foreign);
  let mutations = 0;
  const refuse = async () => {
    invalidateThreadCheckpointCache(null, ctx);
    await assert.rejects(updateStateAtomically(() => { mutations++; }, {home:ctx.home}), {code:'STATE_MANIFEST_INVALID'});
    assert.equal(mutations, 0);
  };
  await refuse();
  assert.deepEqual(await readFile(foreign), before);
  await rm(foreign);
  await atomicWriteJson(ctx.stateFilePath, { _storageFormat:3, _revision:8, chats:[] });
  await refuse();
});

test('an interrupted partial checkpoint batch stays invisible and a corrupted staged file is never collected', async t => {
  const ctx = await unindexedWorkspace(t, [{id:'a', checkpointId:null}, {id:'b', checkpointId:null}]);
  const before = await readFile(ctx.stateFilePath);
  const candidate = await loadState({home:ctx.home});
  for (const chat of candidate.chats) chat.messages.push({ id:chat.id, role:'user', content:'staged only' });
  await assert.rejects(persistStateAtomically(candidate, {ctx, _writeState:async () => { throw new Error('stop'); }}), /stop/);
  const names = await readdir(ctx.threadsDir);
  assert.equal(names.length, 2);
  // Recreate the on-disk prefix after only one of the two atomic renames.
  await rm(join(ctx.threadsDir, names[1]));
  invalidateThreadCheckpointCache(null, ctx);
  const cold = await loadState({home:ctx.home});
  assert.ok(cold.chats.every(chat => !chat.messages.length));
  const path = join(ctx.threadsDir, names[0]);
  const edited = JSON.parse(await readFile(path));
  edited.messages[0].content = 'other history';
  await atomicWriteJson(path, edited);
  invalidateThreadCheckpointCache(null, ctx);
  let mutations = 0;
  await assert.rejects(updateStateAtomically(() => { mutations++; }, {home:ctx.home}), {code:'STATE_CHECKPOINT_INVALID'});
  assert.equal(mutations, 0);
  assert.deepEqual(await readFile(ctx.stateFilePath), before);
  assert.deepEqual(JSON.parse(await readFile(path)), edited);
});

test('a foreign predecessor alone still blocks unindexed V3 writes', async t => {
  const ctx = await unindexedWorkspace(t, []);
  const path = join(ctx.home, 'desktop/backups/previous-state.json');
  await atomicWriteJson(path, { _storageFormat:3, _revision:6, chats:[] });
  const backup = await readFile(path);
  let writes = 0;
  await assert.rejects(updateStateAtomically(() => { writes++; }, {home:ctx.home}), {code:'STATE_MANIFEST_INVALID'});
  assert.equal(writes, 0);
  assert.deepEqual(await readFile(path), backup);
});

const failCommit = async () => { throw Object.assign(new Error('before manifest rename'), { code:'EIO' }); };
const newChat = id => ({id, mode:'chat', title:id, messages:[{id:'m-'+id, role:'user', content:'history '+id, createdAt:'2026-01-01T00:00:00.000Z'}]});

test('an unindexed manifest with one valid reference cannot prune another history on a settings save', async t => {
  const ctx = await unindexedWorkspace(t, []);
  await rm(ctx.stateFilePath);
  await updateStateAtomically(state => { state.chats = ['kept','other'].map(newChat); }, {home:ctx.home});
  const manifest = JSON.parse(await readFile(ctx.stateFilePath));
  delete manifest._chatIndexHash;
  const path = join(ctx.threadsDir, manifest.chats.pop().checkpointId+'.json');
  const bytes = await readFile(path);
  await atomicWriteJson(ctx.stateFilePath, manifest);
  invalidateThreadCheckpointCache(null, ctx);
  let mutations = 0;
  await assert.rejects(updateStateAtomically(state => { mutations++; state.settings.touch = true; }, {home:ctx.home}),
    {code:'STATE_MANIFEST_INVALID'});
  assert.equal(mutations, 0);
  assert.deepEqual(await readFile(path), bytes);
  assert.deepEqual(JSON.parse(await readFile(ctx.stateFilePath)), manifest);
});

test('verified pre-index history can migrate after a failed save without publishing staged changes', async t => {
  const ctx = await fixture(t);
  const manifest = JSON.parse(await readFile(ctx.stateFilePath));
  delete manifest._chatIndexHash;
  await atomicWriteJson(ctx.stateFilePath, manifest);
  invalidateThreadCheckpointCache(null,ctx);
  const state = await loadState({home:ctx.home});
  state.chats.push(newChat('additional'));
  await assert.rejects(persistStateAtomically(state,{ctx,_writeState:failCommit}),{code:'EIO'});
  invalidateThreadCheckpointCache(null,ctx);
  const cold = await loadState({home:ctx.home});
  assert.deepEqual(cold.chats.map(c=>c.id),['kept']);
  assert.equal(cold.chats[0].messages[0].content,'Committed message');
  await updateStateAtomically(s=>{s.settings.touch=true;},{home:ctx.home});
  assert.equal((await readdir(ctx.threadsDir)).length,1);
});

test('first ever save can retry after repeated manifest EIO without importing uncommitted files', async t => {
  const ctx = await unindexedWorkspace(t, []);
  await rm(ctx.stateFilePath);
  for (const id of ['first','second']) {
    const state = await loadState({home:ctx.home});
    state.chats = [newChat(id)];
    await assert.rejects(persistStateAtomically(state,{ctx,_writeState:failCommit}),{code:'EIO'});
    invalidateThreadCheckpointCache(null,ctx);
    assert.ok((await readdir(ctx.threadsDir)).length > 0);
    assert.ok((await loadState({home:ctx.home})).chats.every(c=>!c.messages.length));
  }
  await updateStateAtomically(s=>{s.chats=[newChat('final')];},{home:ctx.home});
  invalidateThreadCheckpointCache(null,ctx);
  assert.deepEqual((await loadState({home:ctx.home})).chats.map(c=>c.id), ['final']);
  assert.equal((await readdir(ctx.threadsDir)).length,1);
  await assert.rejects(stat(join(ctx.home,'desktop/backups/pending-checkpoints.json')),{code:'ENOENT'});
});

test('first save staging is no authority to adopt unknown or corrupt history', async t => {
  const ctx = await unindexedWorkspace(t, []);
  await rm(ctx.stateFilePath);
  const state = await loadState({home:ctx.home});
  state.chats = [newChat('first')];
  await assert.rejects(persistStateAtomically(state,{ctx,_writeState:failCommit}),{code:'EIO'});
  const path = join(ctx.threadsDir,(await readdir(ctx.threadsDir))[0]);
  const foreign = join(ctx.threadsDir,'orphan.json');
  await atomicWriteJson(foreign,{messages:[]});
  invalidateThreadCheckpointCache(null,ctx);
  await assert.rejects(updateStateAtomically(()=>{},{home:ctx.home}),{code:'STATE_MANIFEST_INVALID'});
  await rm(foreign);
  await atomicWriteJson(path,{messages:[]});
  invalidateThreadCheckpointCache(null,ctx);
  await assert.rejects(updateStateAtomically(()=>{},{home:ctx.home}), {code:'STATE_CHECKPOINT_INVALID'});
  assert.deepEqual(JSON.parse(await readFile(path)),{messages:[]});
});

test('a leftover first-save plan cannot authorize initialization after a committed manifest disappears', async t => {
  const ctx = await unindexedWorkspace(t, []);
  await rm(ctx.stateFilePath);
  const pending = join(ctx.home, 'desktop/backups/pending-checkpoints.json');
  const state = await loadState({home:ctx.home});
  state.chats = [newChat('history')];
  let plan;
  await persistStateAtomically(state, {ctx, _writeState: async (path, next) => {
    plan = JSON.parse(await readFile(pending));
    await atomicWriteJson(path, next);
  }});
  const manifest = JSON.parse(await readFile(ctx.stateFilePath));
  const path = join(ctx.threadsDir, manifest.chats[0].checkpointId+'.json');
  const bytes = await readFile(path);
  // Recreate the precise disk state of interrupted cleanup, including the old format.
  await rm(ctx.stateFilePath);
  for (const marker of [plan, {...plan,source:'initial'}]) {
    await atomicWriteJson(pending, marker);
    for (let attempt=0; attempt<2; attempt++) {
      invalidateThreadCheckpointCache(null,ctx);
      let mutations=0;
      await assert.rejects(updateStateAtomically(()=>{ mutations++; },{home:ctx.home}),{code:'STATE_MANIFEST_INVALID'});
      assert.equal(mutations,0);
      assert.deepEqual(await readFile(path),bytes);
      await assert.rejects(stat(ctx.stateFilePath),{code:'ENOENT'});
    }
  }
});

for (const replace of [false, true]) {
  test('restoring a workspace during initialization preserves history and predecessor, replacement = '+replace, async t => {
    const ctx = await unindexedWorkspace(t, []);
    await rm(ctx.stateFilePath);
    const saved = await fixture(t);
    const manifest = JSON.parse(await readFile(saved.stateFilePath));
    const previous = join(ctx.home,'desktop/backups/previous-state.json');
    const name = (await readdir(saved.threadsDir))[0];
    const bytes = await readFile(join(saved.threadsDir,name));
    await assert.rejects(updateStateAtomically(async state => {
      await atomicWriteJson(join(ctx.threadsDir,name),JSON.parse(bytes));
      await atomicWriteJson(previous,manifest);
      await atomicWriteJson(ctx.stateFilePath,manifest);
      state.settings.language = 'en';
      if (replace) return structuredClone(state);
    },ctx),{code:'STATE_CONFLICT',statusCode:409});
    for (const path of [previous,ctx.stateFilePath]) assert.deepEqual(JSON.parse(await readFile(path)),manifest);
    assert.deepEqual(await readFile(join(ctx.threadsDir,name)),bytes);
    invalidateThreadCheckpointCache(null,ctx);
    assert.equal((await loadState(ctx)).chats[0].messages[0].id,'original');
  });
}

test('exclusive initial publication cannot clobber a manifest installed during staging', async t => {
  const ctx = await unindexedWorkspace(t, []);
  await rm(ctx.stateFilePath);
  const state = await loadState(ctx);
  state.chats = [newChat('staged')];
  const foreign = {_storageFormat:3,_revision:88,chats:[]};
  await assert.rejects(persistStateAtomically(state,{ctx,_writeState:async(path,next)=>{
    await atomicWriteJson(path,next);
    await atomicWriteJson(ctx.stateFilePath,foreign);
  }}),{code:'STATE_CONFLICT',statusCode:409});
  assert.deepEqual(JSON.parse(await readFile(ctx.stateFilePath)),foreign);
});

test('a staged manifest is never an unused first-save token after interrupted cleanup', async t=>{
  const ctx=await unindexedWorkspace(t,[]);
  await rm(ctx.stateFilePath);
  const state=await loadState(ctx);
  state.chats=[newChat('kept')];
  const pending=join(ctx.home,'desktop/backups/pending-checkpoints.json');
  let marker, stage;
  await persistStateAtomically(state,{ctx,_writeState:async(path,next)=>{
    marker=JSON.parse(await readFile(pending));
    stage=join(ctx.home,'desktop','first-'+marker.source+'.pending');
    await atomicWriteJson(path,next);
  }});
  await atomicWriteJson(stage,JSON.parse(await readFile(ctx.stateFilePath)));
  await atomicWriteJson(pending,marker);
  await rm(ctx.stateFilePath);
  invalidateThreadCheckpointCache(null,ctx);
  await assert.rejects(updateStateAtomically(()=>{},ctx),{code:'STATE_MANIFEST_INVALID'});
  assert.equal((await readdir(ctx.threadsDir)).length,1);
});

test('an indexed save rechecks the version after staging and preserves a restored backup',async t=>{
  const ctx=await fixture(t);
  const state=await loadState(ctx);
  const current=JSON.parse(await readFile(ctx.stateFilePath));
  const restored={...current,_revision:current._revision+10,settings:{...current.settings,language:'restored'}};
  const backup=join(ctx.home,'desktop/backups/previous-state.json');
  const before={...current,settings:{...current.settings,language:'prior'}};
  await atomicWriteJson(backup,before);
  state.settings.language='stale';
  await assert.rejects(persistStateAtomically(state,{ctx,_writeState:async(path,next)=>{
    await atomicWriteJson(path,next);
    await atomicWriteJson(ctx.stateFilePath,restored);
  }}),{code:'STATE_CONFLICT',statusCode:409});
  assert.deepEqual(JSON.parse(await readFile(ctx.stateFilePath)),restored);
  assert.deepEqual(JSON.parse(await readFile(backup)),before);
});

test('a failed deletion cannot retire the last good predecessor or its transcript',async t=>{
  const ctx=await fixture(t);
  const previous=join(ctx.home,'desktop/backups/previous-state.json');
  await updateStateAtomically(s=>{s.chats[0].messages.push({id:'next',role:'assistant',content:'new'});},ctx);
  const backup=await readFile(previous);
  const active=await readFile(ctx.stateFilePath);
  const threads=await readdir(ctx.threadsDir);
  const state=await loadState(ctx);
  state.chats=[];
  await assert.rejects(persistStateAtomically(state,{ctx,_writeState:failCommit}),{code:'EIO'});
  assert.deepEqual(await readFile(previous),backup);
  assert.deepEqual(await readFile(ctx.stateFilePath),active);
  assert.deepEqual(await readdir(ctx.threadsDir),threads);
});

test('failure after writing the first staging file still permits a cold retry',async t=>{
  const ctx=await unindexedWorkspace(t,[]);
  await rm(ctx.stateFilePath);
  const s=await loadState(ctx);
  s.chats=[newChat('aborted')];
  await assert.rejects(persistStateAtomically(s,{ctx,_writeState:async(path,next)=>{
    await atomicWriteJson(path,next);
    await failCommit();
  }}),{code:'EIO'});
  invalidateThreadCheckpointCache(null,ctx);
  await updateStateAtomically(next=>{next.chats=[newChat('retried')];},ctx);
  assert.deepEqual((await loadState(ctx)).chats.map(c=>c.id),['retried']);
  assert.equal((await readdir(ctx.threadsDir)).length,1);
});

test('indexed commits never collect unknown files or another chat restored beside the active manifest',async t=>{
  const ctx=await fixture(t);
  const source=await fixture(t);
  await updateStateAtomically(s=>{s.chats=[newChat('foreign')];},source);
  const name=JSON.parse(await readFile(source.stateFilePath)).chats[0].checkpointId+'.json';
  const foreign=join(ctx.threadsDir,name);
  const sidecar=join(ctx.threadsDir,'restore.json');
  await atomicWriteJson(foreign,JSON.parse(await readFile(join(source.threadsDir,name))));
  await atomicWriteJson(sidecar,{threadId:'restore',messages:[{content:'preserve'}]});
  const bytes=await Promise.all([foreign,sidecar].map(path=>readFile(path)));
  for(let i=0;i<3;i++) await updateStateAtomically(s=>{s.settings.step=i;},ctx);
  assert.deepEqual(await Promise.all([foreign,sidecar].map(path=>readFile(path))),bytes);
});

test('overlapping writers cannot both publish the same base revision',async t=>{
  const ctx=await fixture(t);
  const first=await loadState(ctx), second=await loadState(ctx);
  first.settings.winner='first';
  second.settings.winner='second';
  const outcomes=await Promise.allSettled([first,second].map(state=>persistStateAtomically(state,{ctx})));
  assert.equal(outcomes.filter(x=>x.status==='fulfilled').length,1);
  assert.equal(outcomes.find(x=>x.status==='rejected').reason.code,'STATE_CONFLICT');
});

test('a failed indexed write cannot authorize cleanup after its staging file is replaced', async t=>{
  const ctx=await fixture(t);
  const state=await loadState(ctx);
  state.chats[0].messages.push({id:'extra',role:'user',content:'not committed'});
  await assert.rejects(persistStateAtomically(state,{ctx,_writeState:async()=>{throw new Error('interrupted');}}),/interrupted/);
  const plan=JSON.parse(await readFile(join(ctx.home,'desktop/backups/pending-checkpoints.json')));
  const path=join(ctx.threadsDir,plan.checkpoints[0]+'.json');
  await atomicWriteJson(path,{threadId:'restored',messages:[{id:'restore',content:'keep original'}]});
  const bytes=await readFile(path);
  await updateStateAtomically(next=>{next.settings.fixture='after';},ctx);
  assert.deepEqual(await readFile(path),bytes);
  assert.deepEqual((await loadState(ctx)).chats[0].messages.map(m=>m.id),['original']);
});

test('a restored predecessor with matching revision and chat ID is not ours to prune',async t=>{
  const ctx=await fixture(t), foreign=await fixture(t);
  const backup=join(ctx.home,'desktop/backups/previous-state.json');
  await updateStateAtomically(s=>{s.chats[0].messages[0].content='restored elsewhere';},foreign);
  const restored=await readFile(foreign.stateFilePath);
  const name=JSON.parse(restored).chats[0].checkpointId+'.json';
  const path=join(ctx.threadsDir,name);
  await atomicWriteJson(path,JSON.parse(await readFile(join(foreign.threadsDir,name))));
  const bytes=await readFile(path);
  for(let i=0;i<2;i++)await updateStateAtomically(s=>{s.settings.fixture=i;},ctx);
  assert.equal(JSON.parse(restored)._revision+1,JSON.parse(await readFile(ctx.stateFilePath))._revision);
  await atomicWriteJson(backup,JSON.parse(restored));
  for(let i=2;i<5;i++)await updateStateAtomically(s=>{s.settings.fixture=i;},ctx);
  assert.deepEqual(await readFile(path),bytes);
  const dir=join(ctx.home,'desktop/backups');
  const files=await readdir(dir);
  const originals=await Promise.all(files.filter(f=>f.endsWith('.json')).map(f=>readFile(join(dir,f))));
  assert.equal(originals.filter(data=>data.equals(restored)).length,1);
  assert.equal((await loadState(ctx)).chats[0].messages[0].content,'Committed message');
});

test('ordinary rotations keep one predecessor without retaining unrelated copies',async t=>{
  const ctx=await fixture(t);
  const dir=join(ctx.home,'desktop/backups');
  for(let i=0;i<5;i++){
    const prior=await readFile(ctx.stateFilePath);
    await updateStateAtomically(s=>{s.chats[0].messages.push({id:'new-'+i,role:'user',content:'next'+i});},ctx);
    assert.deepEqual(await readFile(join(dir,'previous-state.json')),prior);
    assert.equal((await readdir(ctx.threadsDir)).length,2);
    assert.deepEqual((await readdir(dir)).filter(name=>name.startsWith('preserved-')),[]);
  }
});

test('a preserved backup sharing a live checkpoint survives later rotations and cold restore',async t=>{
  const ctx=await fixture(t);
  const dir=join(ctx.home,'desktop/backups');
  const original=JSON.parse(await readFile(ctx.stateFilePath));
  const external={...original,settings:{...original.settings,fixture:'external'}};
  await mkdir(dir,{recursive:true});
  await atomicWriteJson(join(dir,'previous-state.json'),external);
  await updateStateAtomically(s=>{s.chats[0].messages.push({id:'later',role:'user',content:'next'});},ctx);
  for(let i=0;i<4;i++)await updateStateAtomically(s=>{s.settings.fixture=i;},ctx);
  const names=(await readdir(dir)).filter(name=>name.startsWith('preserved-'));
  assert.equal(names.length,1);
  const restored=JSON.parse(await readFile(join(dir,names[0])));
  assert.deepEqual(restored,external);
  await atomicWriteJson(ctx.stateFilePath,restored);
  invalidateThreadCheckpointCache(null,{threadsDir:ctx.threadsDir});
  const cold=await loadState({home:ctx.home});
  assert.deepEqual(cold.chats[0].messages.map(m=>m.id),['original']);
});

test('deleting the active chat retires only transcripts independent backups no longer need',async t=>{
  const ctx=await fixture(t);
  const dir=join(ctx.home,'desktop/backups');
  await mkdir(dir,{recursive:true});
  const expected=new Map();
  for(let i=0;i<2;i++){
    const manifest=JSON.parse(await readFile(ctx.stateFilePath));
    manifest.settings.fixture='independent-'+i;
    const name=manifest.chats[0].checkpointId+'.json';
    expected.set(name,await readFile(join(ctx.threadsDir,name)));
    await atomicWriteJson(join(dir,'previous-state.json'),manifest);
    await updateStateAtomically(s=>{s.chats[0].messages.push({id:'step-'+i,role:'user',content:'next'});},ctx);
  }
  await updateStateAtomically(s=>{s.chats=[];},ctx);
  await updateStateAtomically(s=>{s.settings.fixture='after deletion';},ctx);
  assert.deepEqual((await readdir(ctx.threadsDir)).sort(),[...expected.keys()].sort());
  for(const [name,bytes] of expected)assert.deepEqual(await readFile(join(ctx.threadsDir,name)),bytes);
  const backups=(await readdir(dir)).filter(name=>name.startsWith('preserved-'));
  assert.equal(backups.length,2);
  for(const name of backups){
    const manifest=JSON.parse(await readFile(join(dir,name)));
    await atomicWriteJson(ctx.stateFilePath,manifest);
    invalidateThreadCheckpointCache(null,{threadsDir:ctx.threadsDir});
    const restored=await loadState({home:ctx.home});
    assert.deepEqual(restored.chats[0].messages.map(m=>m.id),manifest.settings.fixture==='independent-0'?['original']:['original','step-0']);
  }
});
