/**
 * trash.test.js — pin the safe-delete + restore + list + prune
 * lifecycle. All tests run against a fresh MELO_HOME tempdir.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile, mkdir, stat, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function freshTrash() {
  const mod = await import(`./trash.js?tc=${Date.now()}-${Math.random()}`);
  return mod;
}

async function freshGate() {
  const grants = await import('./chatScopedGrants.js');
  grants.clearChat();
  const gate = await import('./fileSafetyGate.js');
  gate._clearPendingForTests();
  return gate;
}

import { deleteToTrash } from './_testHelpers.js';


// MELO_HOME and the user workspace must be distinct — files inside
// MELO_HOME classify as melo_internal and are hard-blocked on restore.
// Tests mirror the production separation.
//
// Codex D round 3 (2026-05-03): the workspace dir is realpath()'d so
// macOS's /tmp → /private/tmp (and /var → /private/var) symlink chain
// doesn't make the gate's commit-time re-resolve mismatch the
// approval-time path. Production callers must do the same — workspace
// roots are stored canonical in melo's config.
async function withTempMeloHome(fn) {
  const home = await mkdtemp(join(tmpdir(), 'melo-trash-home-'));
  const ws = await realpath(await mkdtemp(join(tmpdir(), 'melo-trash-ws-')));
  const prev = process.env.MELO_HOME;
  process.env.MELO_HOME = home;
  try {
    await mkdir(home, { recursive: true });
    await mkdir(ws, { recursive: true });
    // Pass the workspace dir; tests that touch MELO_HOME directly
    // can read process.env.MELO_HOME or accept a 2nd arg.
    await fn(ws, home);
  } finally {
    if (prev === undefined) delete process.env.MELO_HOME;
    else process.env.MELO_HOME = prev;
    await rm(home, { recursive: true, force: true });
    await rm(ws, { recursive: true, force: true });
  }
}

async function fileExists(p) {
  try { await stat(p); return true; } catch { return false; }
}

// ─── public delete (via gate token-bound flow) ─────────────────────────────────────────────────

test('_unsafeSafeDeleteToTrashRaw moves a single file to trash and unlinks original', async () => {
  await withTempMeloHome(async (home) => {
    const trash = await freshTrash();
    const gate = await freshGate();
    const target = join(home, 'work', 'a.txt');
    await mkdir(join(home, 'work'), { recursive: true });
    await writeFile(target, 'hello', 'utf8');

    const result = await deleteToTrash(gate, trash, [target], {
      reason: 'test',
      requestedBy: 'agent',
      chatId: 'chat-A',
    });

    assert.equal(result.removed.length, 1);
    assert.equal(result.failed.length, 0);
    assert.equal(await fileExists(target), false, 'original should be unlinked');
    assert.equal(await fileExists(result.manifestPath), true, 'manifest exists');

    const manifest = JSON.parse(await readFile(result.manifestPath, 'utf8'));
    assert.equal(manifest.requestedBy, 'agent');
    assert.equal(manifest.chatId, 'chat-A');
    assert.equal(manifest.reason, 'test');
    assert.equal(manifest.restorable, true);
    assert.equal(manifest.files.length, 1);
    assert.equal(manifest.files[0].originalPath, target);
    assert.equal(manifest.files[0].size, 5);
    assert.match(manifest.files[0].sha256 || '', /^[0-9a-f]{64}$/);
    assert.match(manifest.expiresAfter, /^\d{4}-\d{2}-\d{2}T/);
  });
});

test('_unsafeSafeDeleteToTrashRaw fails cleanly when source does not exist', async () => {
  await withTempMeloHome(async (home) => {
    const trash = await freshTrash();
    const gate = await freshGate();
    await assert.rejects(
      deleteToTrash(gate, trash, [join(home, 'nope.txt')]),
      /source not found/i,
    );
    // No orphan trash dir left behind
    const trashRoot = join(home, '.melo-trash');
    let entries = [];
    try { entries = await readdir(trashRoot); } catch {}
    assert.deepEqual(entries, [], 'trash root should be empty after a failed delete');
  });
});

test('_unsafeSafeDeleteToTrashRaw refuses directories (round 13 followup #2: no atomic dirfd-walk)', async () => {
  // Round 13 follow-up #2 (2026-05-03): recursive directory delete
  // is refused entirely until a dirfd-walk implementation lands.
  // The user-facing path is to delete entries one at a time via
  // file_delete, or use bash (Phase 2D gate).
  await withTempMeloHome(async (home) => {
    const trash = await freshTrash();
    const gate = await freshGate();
    const dir = join(home, 'work', 'mydir');
    await mkdir(join(dir, 'sub'), { recursive: true });
    await writeFile(join(dir, 'a.txt'), 'a', 'utf8');
    await writeFile(join(dir, 'sub', 'b.txt'), 'b', 'utf8');

    await assert.rejects(
      deleteToTrash(gate, trash, [dir]),
      /refuses to delete directory|recursive directory delete is not yet supported/i,
    );
    // Original tree untouched.
    assert.equal(await fileExists(join(dir, 'a.txt')), true);
    assert.equal(await fileExists(join(dir, 'sub', 'b.txt')), true);
  });
});

test('_unsafeSafeDeleteToTrashRaw batch: multiple files in one operation = one folder', async () => {
  await withTempMeloHome(async (home) => {
    const trash = await freshTrash();
    const gate = await freshGate();
    await mkdir(join(home, 'w'), { recursive: true });
    const a = join(home, 'w', 'a.txt');
    const b = join(home, 'w', 'b.txt');
    await writeFile(a, 'A', 'utf8');
    await writeFile(b, 'B', 'utf8');

    const result = await deleteToTrash(gate, trash, [a, b]);
    assert.equal(result.removed.length, 2);

    const manifest = JSON.parse(await readFile(result.manifestPath, 'utf8'));
    assert.equal(manifest.files.length, 2);
    assert.deepEqual(
      manifest.files.map(f => f.originalPath).sort(),
      [a, b].sort(),
    );
  });
});

test('_unsafeSafeDeleteToTrashRaw: one missing source aborts ALL deletes (no partial damage)', async () => {
  await withTempMeloHome(async (home) => {
    const trash = await freshTrash();
    const gate = await freshGate();
    await mkdir(join(home, 'w'), { recursive: true });
    const a = join(home, 'w', 'a.txt');
    const ghost = join(home, 'w', 'ghost.txt');
    await writeFile(a, 'A', 'utf8');

    await assert.rejects(deleteToTrash(gate, trash, [a, ghost]), /source not found/i);
    // a must still exist — we backed out before any unlink
    assert.equal(await fileExists(a), true, 'real file should not be unlinked when batch fails');
  });
});

// ─── listTrash / restoreFromTrash / purge ──────────────────────────────

test('listTrash returns all entries newest-first', async () => {
  await withTempMeloHome(async (home) => {
    const trash = await freshTrash();
    const gate = await freshGate();
    const { listTrash } = trash;
    await mkdir(join(home, 'w'), { recursive: true });
    const a = join(home, 'w', 'a.txt');
    const b = join(home, 'w', 'b.txt');
    await writeFile(a, '1', 'utf8');
    await writeFile(b, '2', 'utf8');
    await deleteToTrash(gate, trash, [a]);
    // Sleep 5ms so deletedAt timestamps differ
    await new Promise(r => setTimeout(r, 5));
    await deleteToTrash(gate, trash, [b]);
    const list = await listTrash();
    assert.equal(list.length, 2);
    assert.ok(
      list[0].deletedAt >= list[1].deletedAt,
      `newest first; got ${list[0].deletedAt} then ${list[1].deletedAt}`,
    );
  });
});

test('listTrash returns [] when no trash dir exists', async () => {
  await withTempMeloHome(async () => {
    const { listTrash } = await freshTrash();
    const list = await listTrash();
    assert.deepEqual(list, []);
  });
});

test('restoreFromTrash brings files back and (default) cleans the entry', async () => {
  await withTempMeloHome(async (home) => {
    const trash = await freshTrash();
    const gate = await freshGate();
    const { restoreFromTrash, listTrash } = trash;
    const target = join(home, 'w', 'a.txt');
    await mkdir(join(home, 'w'), { recursive: true });
    await writeFile(target, 'original', 'utf8');

    const del = await deleteToTrash(gate, trash, [target]);
    assert.equal(await fileExists(target), false);

    const result = await restoreFromTrash(del.operationId);
    assert.deepEqual(result.restored, [target]);
    assert.equal(result.fullyRestored, true);
    assert.equal(await fileExists(target), true);
    assert.equal(await readFile(target, 'utf8'), 'original');

    // Trash entry purged after full restore
    const list = await listTrash();
    assert.equal(list.length, 0);
  });
});

test('restoreFromTrash refuses to clobber an existing file (default)', async () => {
  await withTempMeloHome(async (home) => {
    const trash = await freshTrash();
    const gate = await freshGate();
    const { restoreFromTrash } = trash;
    const target = join(home, 'w', 'a.txt');
    await mkdir(join(home, 'w'), { recursive: true });
    await writeFile(target, 'original', 'utf8');
    const del = await deleteToTrash(gate, trash, [target]);

    // User writes a new file at the same spot before restoring.
    await writeFile(target, 'new content', 'utf8');

    const result = await restoreFromTrash(del.operationId);
    assert.equal(result.fullyRestored, false);
    assert.equal(result.skipped.length, 1);
    assert.equal(result.restored.length, 0);
    // The new content must NOT have been overwritten.
    assert.equal(await readFile(target, 'utf8'), 'new content');
  });
});

test('restoreFromTrash with overwrite:true clobbers existing files', async () => {
  await withTempMeloHome(async (home) => {
    const trash = await freshTrash();
    const gate = await freshGate();
    const { restoreFromTrash } = trash;
    const target = join(home, 'w', 'a.txt');
    await mkdir(join(home, 'w'), { recursive: true });
    await writeFile(target, 'original', 'utf8');
    const del = await deleteToTrash(gate, trash, [target]);
    await writeFile(target, 'collision', 'utf8');

    const result = await restoreFromTrash(del.operationId, { overwrite: true });
    assert.equal(result.fullyRestored, true);
    assert.equal(await readFile(target, 'utf8'), 'original');
  });
});

test('restoreFromTrash on unknown operationId throws', async () => {
  await withTempMeloHome(async () => {
    const { restoreFromTrash } = await freshTrash();
    await assert.rejects(restoreFromTrash('not-a-real-id'), /No trash entry/);
  });
});

test('purgeTrashEntry removes the entry permanently', async () => {
  await withTempMeloHome(async (home) => {
    const trash = await freshTrash();
    const gate = await freshGate();
    const { purgeTrashEntry, listTrash } = trash;
    const target = join(home, 'w', 'a.txt');
    await mkdir(join(home, 'w'), { recursive: true });
    await writeFile(target, 'x', 'utf8');
    const del = await deleteToTrash(gate, trash, [target]);

    const result = await purgeTrashEntry(del.operationId);
    assert.equal(result.purged, del.folderName);
    assert.equal((await listTrash()).length, 0);
  });
});

test('purgeTrashEntry on unknown operationId throws', async () => {
  await withTempMeloHome(async () => {
    const { purgeTrashEntry } = await freshTrash();
    await assert.rejects(purgeTrashEntry('not-a-real-id'), /No trash entry/);
  });
});

// ─── pruneTrashHint ────────────────────────────────────────────────────

test('pruneTrashHint reports nothing for fresh entries', async () => {
  await withTempMeloHome(async (home) => {
    const trash = await freshTrash();
    const gate = await freshGate();
    const { pruneTrashHint } = trash;
    const target = join(home, 'w', 'a.txt');
    await mkdir(join(home, 'w'), { recursive: true });
    await writeFile(target, 'x', 'utf8');
    await deleteToTrash(gate, trash, [target]);

    const { expired } = await pruneTrashHint();
    assert.deepEqual(expired, []);
  });
});

test('pruneTrashHint flags entries past the 7-day retention but does NOT delete them', async () => {
  await withTempMeloHome(async (home) => {
    const trash = await freshTrash();
    const gate = await freshGate();
    const { pruneTrashHint, listTrash, TRASH_RETENTION_MS } = trash;
    const target = join(home, 'w', 'a.txt');
    await mkdir(join(home, 'w'), { recursive: true });
    await writeFile(target, 'x', 'utf8');
    const del = await deleteToTrash(gate, trash, [target]);

    // Simulate "now" being 8 days later.
    const future = new Date(Date.now() + TRASH_RETENTION_MS + 24 * 60 * 60 * 1000);
    const { expired } = await pruneTrashHint(future);
    assert.equal(expired.length, 1);
    assert.equal(expired[0].operationId, del.operationId);

    // The entry MUST still be on disk — pruneTrashHint never deletes.
    const list = await listTrash();
    assert.equal(list.length, 1, 'pruneTrashHint must never auto-delete');
  });
});

// ─── Folder-name shape ─────────────────────────────────────────────────

test('_unsafeSafeDeleteToTrashRaw folder name has shape YYYY-MM-DD_<12-char-hash>', async () => {
  await withTempMeloHome(async (home) => {
    const trash = await freshTrash();
    const gate = await freshGate();
    const target = join(home, 'a.txt');
    await writeFile(target, 'x', 'utf8');
    const result = await deleteToTrash(gate, trash, [target]);
    assert.match(result.folderName, /^\d{4}-\d{2}-\d{2}_[0-9a-f]{12}$/);
  });
});
test('reusing an operation id never overwrites a previous recoverable delete',async()=>{
  await withTempMeloHome(async ws=>{
    const trash=await freshTrash(),gate=await freshGate();
    const first=join(ws,'one'),second=join(ws,'two');
    await writeFile(first,'one');await writeFile(second,'two');
    const {operationId}=await deleteToTrash(gate,trash,first);
    await assert.rejects(deleteToTrash(gate,trash,second,{operationId}),{code:'EEXIST'});
    assert.equal(await readFile(second,'utf8'),'two');
    await trash.restoreFromTrash(operationId);
    assert.equal(await readFile(first,'utf8'),'one');
  });
});

test('a changed member aborts a batch before any original moves',async()=>{
  await withTempMeloHome(async ws=>{
    const trash=await freshTrash(),gate=await freshGate();
    const paths=['alpha','beta','gamma'].map(name=>join(ws,name));
    await Promise.all(paths.map(path=>writeFile(path,'first')));
    trash._setPostBackupHookForTests(()=>writeFile(paths[1],'later'));
    const result=await deleteToTrash(gate,trash,paths);
    assert.deepEqual(result.removed,[]);
    assert.equal(result.failed.length,3);
    assert.deepEqual(await Promise.all(paths.map(path=>readFile(path,'utf8'))),['first','later','first']);
  });
});
test('restoring a deleted regular file preserves execution bits and user metadata before purge',async()=>{
  const {chmod}=await import('node:fs/promises');
  const {execFileSync}=await import('node:child_process');
  await withTempMeloHome(async ws=>{
    const trash=await freshTrash(),gate=await freshGate(),file=join(ws,'script');
    await writeFile(file,'#!/bin/sh\nexit 0\n');
    await chmod(file,0o751);
    if(process.platform==='darwin')execFileSync('/usr/bin/xattr',['-w','user.melo.test','synthetic',file]);
    const deleted=await deleteToTrash(gate,trash,file);
    const restored=await trash.restoreFromTrash(deleted.operationId);
    assert.ok(restored.fullyRestored);
    assert.equal((await stat(file)).mode&0o777,0o751);
    if(process.platform==='darwin')assert.equal(execFileSync('/usr/bin/xattr',['-p','user.melo.test',file],{encoding:'utf8'}).trim(),'synthetic');
    assert.equal((await trash.listTrash()).length,0);
  });
});

test('a failed metadata restore leaves the retained original and target intact',async t=>{
  const {_raw}=await import('./dirfdOps.js');
  await withTempMeloHome(async ws=>{
    const trash=await freshTrash(),gate=await freshGate(),file=join(ws,'script');
    await writeFile(file,'body',{mode:0o700});
    const deleted=await deleteToTrash(gate,trash,file);
    const spy=t.mock.method(_raw,'copyMetadata',()=>{throw new Error('copy metadata failed');});
    await assert.rejects(trash.restoreFromTrash(deleted.operationId),{code:'RESTORE_METADATA_UNAVAILABLE'});
    spy.mock.restore();
    await assert.rejects(stat(file),{code:'ENOENT'});
    const [record]=await trash.listTrash();
    assert.equal((await stat(join(record.opDir,'files',record.files[0].trashedAs))).mode&0o777,0o700);
    await trash.restoreFromTrash(deleted.operationId);
    assert.equal(await readFile(file,'utf8'),'body');
  });
});

test('a batch containing non-restorable permission bits fails before the first move',async t=>{
  const {chmod}=await import('node:fs/promises');
  const {_raw}=await import('./dirfdOps.js');
  await withTempMeloHome(async ws=>{
    const trash=await freshTrash(),gate=await freshGate();
    const files=[join(ws,'plain'),join(ws,'special')];
    for(const file of files) await writeFile(file,'data');
    await chmod(files[1],0o1751);
    assert.equal((await stat(files[1])).mode&0o7000,0o1000);
    const spy=t.mock.method(_raw,'publishAt');
    const res=await deleteToTrash(gate,trash,files).catch(error=>({error}));
    assert.equal(spy.mock.callCount(),0);
    assert.equal(res.error?.code,'DELETE_UNSUPPORTED_METADATA');
    assert.deepEqual(await trash.listTrash(),[]);
    for(const file of files) assert.equal(await readFile(file,'utf8'),'data');
    assert.equal((await stat(files[1])).mode&0o7777,0o1751);
  });
});

test('restart after a partial batch never restores or overwrites unconfirmed members',async t=>{
  const {_raw}=await import('./dirfdOps.js');
  await withTempMeloHome(async ws=>{
    const paths=['left','middle','right'].map(name=>join(ws,name));
    for (const path of paths) await writeFile(path,'original');
    const move=_raw.publishAt;
    const spy=t.mock.method(_raw,'publishAt',(...args)=>{
      if (args[2]==='middle') throw Object.assign(new Error('interrupted'),{code:'EIO'});
      return move(...args);
    });
    const result=await deleteToTrash(await freshGate(),await freshTrash(),paths);
    spy.mock.restore();
    assert.deepEqual(result.removed,[paths[0]]);
    assert.equal(result.failed.length,2);
    await writeFile(paths[1],'edited independently');
    const reopened=await freshTrash();
    const [entry]=await reopened.listTrash();
    assert.deepEqual(entry.files.map(f=>f.originalPath),[paths[0]]);
    assert.deepEqual(entry.unmoved,paths.slice(1));
    await reopened.restoreFromTrash(result.operationId,{overwrite:true});
    assert.deepEqual(await Promise.all(paths.map(p=>readFile(p,'utf8'))),['original','edited independently','original']);
    await assert.rejects(reopened.restoreFromTrash(result.operationId,{overwrite:true}));
    const [retired]=await reopened.listTrash();
    assert.equal(retired.restorable,false);
    const raw=JSON.parse(await readFile(result.manifestPath,'utf8'));
    assert.equal(await readFile(join(result.opDir,'files',raw.files[1].trashedAs),'utf8'),'original');
  });
});
