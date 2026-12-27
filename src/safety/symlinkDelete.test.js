/**
 * symlinkDelete.test.js — Codex D round 7 (2026-05-03) regression.
 *
 * Pins the unix unlink() semantics for delete-via-symlink:
 *   1. workspace/link → outside/benign-file: delete LINK only;
 *      the external file MUST stay.
 *   2. workspace/link → /etc/hosts (sensitive): hard-rejected at
 *      the safeDeleteToTrash gate. The link stays, /etc/hosts
 *      obviously stays.
 *   3. workspace/link → outside/file with a swap injected after
 *      approval: commit catches the swap, abort, BOTH the
 *      original target and the new target are untouched.
 *   4. workspace/dir-link → outside/dir: delete LINK only; the
 *      external directory survives.
 *   5. End-to-end round trip: trash a symlink, restore from trash,
 *      assert the link points at the same target string.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  mkdtemp,
  realpath,
  rm,
  writeFile,
  readFile,
  mkdir,
  symlink,
  readlink,
  lstat,
  stat,
  unlink,
} from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { deleteToTrash } from './_testHelpers.js';

const HOME = homedir();

async function withSplitMeloHome(fn) {
  const home = await mkdtemp(join(tmpdir(), 'melo-symdel-home-'));
  const ws = await realpath(await mkdtemp(join(tmpdir(), 'melo-symdel-ws-')));
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'melo-symdel-out-')));
  const prev = process.env.MELO_HOME;
  process.env.MELO_HOME = home;
  try {
    await mkdir(home, { recursive: true });
    await fn(ws, outside, home);
  } finally {
    if (prev === undefined) delete process.env.MELO_HOME;
    else process.env.MELO_HOME = prev;
    await rm(home, { recursive: true, force: true });
    await rm(ws, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
}

async function freshTrash() {
  return import(`./trash.js?tc=${Date.now()}-${Math.random()}`);
}
async function freshGate() {
  const grants = await import('./chatScopedGrants.js');
  grants.clearChat();
  const gate = await import('./fileSafetyGate.js');
  gate._clearPendingForTests();
  return gate;
}
async function fileExists(p) {
  try { await stat(p); return true; } catch { return false; }
}
async function pathExists(p) {
  try { await lstat(p); return true; } catch { return false; }
}

// ─── 1. benign external target — delete LINK, keep target ─────────────

test('delete workspace symlink → outside benign file: removes the link, leaves the external file intact', async () => {
  await withSplitMeloHome(async (ws, outside) => {
    const trash = await freshTrash();
    const gate = await freshGate();
    const externalFile = join(outside, 'target.txt');
    const link = join(ws, 'link');
    await writeFile(externalFile, 'precious', 'utf8');
    await symlink(externalFile, link);

    const result = await deleteToTrash(gate, trash, [link], { workspacePath: ws });
    assert.equal(result.removed.length, 1);
    assert.equal(result.removed[0], link, 'removed[] reports the link path, not the target');
    // The link itself is gone:
    assert.equal(await pathExists(link), false, 'link removed');
    // The external file MUST still exist:
    assert.equal(await fileExists(externalFile), true, 'external target file MUST be untouched');
    assert.equal(await readFile(externalFile, 'utf8'), 'precious');
  });
});

// ─── 2. sensitive target — hard-rejected ──────────────────────────────

test('delete workspace symlink → /etc/hosts: hard-rejected; link stays', async () => {
  await withSplitMeloHome(async (ws) => {
    const trash = await freshTrash();
    const gate = await freshGate();
    const link = join(ws, 'sneaky');
    await symlink('/etc/hosts', link);

    await assert.rejects(
      deleteToTrash(gate, trash, [link], { workspacePath: ws }),
      /blocked by safety policy/i,
    );
    assert.equal(await pathExists(link), true, 'link must still be present after refusal');
    assert.equal(await readlink(link), '/etc/hosts');
  });
});

// ─── 3. post-approval swap → commit catches; nothing deleted ──────────

test('symlink delete with post-approval swap: commit aborts, both targets untouched', async () => {
  // Setup: ws/link → outside/A. Approve via requestDelete. Before
  // safeDeleteToTrash runs, swap link to point at outside/B. The
  // commit must detect the realpath mismatch and abort. After
  // abort: link still on disk (we may or may not have rewritten it
  // — the test verifies the swap-injected dst is untouched, and the
  // original A target is also untouched).
  await withSplitMeloHome(async (ws, outside) => {
    const trash = await freshTrash();
    const gate = await freshGate();
    const fileA = join(outside, 'a.txt');
    const fileB = join(outside, 'b.txt');
    await writeFile(fileA, 'A', 'utf8');
    await writeFile(fileB, 'B', 'utf8');
    const link = join(ws, 'mylink');
    await symlink(fileA, link);

    let stage = 0;
    const sse = (event, payload) => {
      const decision = stage === 0
        ? { scope: 'once' }
        : { scope: 'once', confirmInput: 'mylink' };
      stage++;
      queueMicrotask(() =>
        gate.resolveFileSafety(payload.requestId, decision.scope, {
          confirmInput: decision.confirmInput,
        }),
      );
    };

    const approved = await gate.requestDelete({
      paths: [link],
      chatId: 'chat-X',
      sseEmitter: sse,
      workspacePath: ws,
    });

    // Attacker race: swap the link target before safeDeleteToTrash
    // gets to commit.
    await unlink(link);
    await symlink(fileB, link);

    await assert.rejects(
      trash.safeDeleteToTrash({ operationTokens: approved.operationTokens }),
      (err) =>
        err.code === 'FILE_SAFETY_DENIED' &&
        /Path mapping changed/i.test(err.message),
    );

    // Both external files untouched:
    assert.equal(await readFile(fileA, 'utf8'), 'A');
    assert.equal(await readFile(fileB, 'utf8'), 'B');
    assert.equal((await trash.listTrash()).length, 0);
  });
});

// ─── 4. directory symlink — delete the LINK, not the dir ──────────────

test('delete workspace symlink → outside/dir: removes the link, leaves the directory intact', async () => {
  await withSplitMeloHome(async (ws, outside) => {
    const trash = await freshTrash();
    const gate = await freshGate();
    const externalDir = join(outside, 'mydir');
    await mkdir(externalDir, { recursive: true });
    await writeFile(join(externalDir, 'inside.txt'), 'kept', 'utf8');
    const link = join(ws, 'dirlink');
    await symlink(externalDir, link);

    const result = await deleteToTrash(gate, trash, [link], { workspacePath: ws });
    assert.equal(result.removed[0], link, 'removed[] is the link path');
    assert.equal(await pathExists(link), false, 'link gone');
    // External directory + contents intact:
    assert.equal(await fileExists(externalDir), true);
    assert.equal(await readFile(join(externalDir, 'inside.txt'), 'utf8'), 'kept');
  });
});

// ─── 5. round-trip: trash a symlink → restore → link points at same target ─

test('round-trip: trash a benign symlink, then restore, link target string preserved', async () => {
  await withSplitMeloHome(async (ws, outside) => {
    const trash = await freshTrash();
    const gate = await freshGate();
    const externalFile = join(outside, 'target.txt');
    const link = join(ws, 'mylink');
    await writeFile(externalFile, 'data', 'utf8');
    await symlink(externalFile, link);

    const del = await deleteToTrash(gate, trash, [link], { workspacePath: ws });
    assert.equal(await pathExists(link), false);
    assert.equal(await fileExists(externalFile), true);

    const restored = await trash.restoreFromTrash(del.operationId);
    assert.equal(restored.fullyRestored, true);
    assert.equal(restored.restored[0], link);
    // Link recreated with the same target string:
    const lst = await lstat(link);
    assert.equal(lst.isSymbolicLink(), true);
    assert.equal(await readlink(link), externalFile);
    // And following the link still reaches the original file:
    assert.equal(await readFile(link, 'utf8'), 'data');
  });
});

// ─── 6. manifest exposes wasSymlink + symlinkTarget + resolvedPathAtDelete ─

test('trash manifest records wasSymlink + symlinkTarget + resolvedPathAtDelete for symlink entries', async () => {
  await withSplitMeloHome(async (ws, outside) => {
    const trash = await freshTrash();
    const gate = await freshGate();
    const externalFile = join(outside, 'tgt.txt');
    const link = join(ws, 'lnk');
    await writeFile(externalFile, 'x', 'utf8');
    await symlink(externalFile, link);

    const del = await deleteToTrash(gate, trash, [link], { workspacePath: ws });
    const manifest = JSON.parse(await readFile(del.manifestPath, 'utf8'));
    const entry = manifest.files[0];
    assert.equal(entry.wasSymlink, true);
    assert.equal(entry.wasDirectory, false);
    assert.equal(entry.symlinkTarget, externalFile);
    assert.equal(entry.resolvedPathAtDelete, externalFile);
    assert.equal(entry.originalPath, link, 'originalPath is the link, not the target');
  });
});

// ─── 7. regular file delete still records wasSymlink: false ──────────

// ─── Codex C round 8 (2026-05-03): restore-side manifest tamper ──────

test('restoreFromTrash REJECTS a manifest with symlinkTarget tampered to /etc/hosts', async () => {
  await withSplitMeloHome(async (ws, outside) => {
    const trash = await freshTrash();
    const gate = await freshGate();
    // Legitimate flow: trash a benign symlink.
    const externalFile = join(outside, 'tgt.txt');
    const link = join(ws, 'lnk');
    await writeFile(externalFile, 'x', 'utf8');
    await symlink(externalFile, link);
    const del = await deleteToTrash(gate, trash, [link], { workspacePath: ws });

    // Attacker tampers the trashed manifest's symlinkTarget.
    const manifest = JSON.parse(await readFile(del.manifestPath, 'utf8'));
    manifest.files[0].symlinkTarget = '/etc/hosts';
    // Also bump resolvedPathAtDelete to match so the tamper-mismatch
    // check doesn't preempt the sensitivity check.
    manifest.files[0].resolvedPathAtDelete = '/etc/hosts';
    await writeFile(del.manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    await assert.rejects(
      trash.restoreFromTrash(del.operationId),
      /Refusing to restore symlink.*symlink target classified as system/i,
    );
    // Verify nothing was created at the link path.
    assert.equal(await pathExists(link), false);
  });
});

test('restoreFromTrash REJECTS a manifest with symlinkTarget tampered to ~/.ssh', async () => {
  await withSplitMeloHome(async (ws, outside) => {
    const trash = await freshTrash();
    const gate = await freshGate();
    const externalFile = join(outside, 'tgt.txt');
    const link = join(ws, 'lnk2');
    await writeFile(externalFile, 'x', 'utf8');
    await symlink(externalFile, link);
    const del = await deleteToTrash(gate, trash, [link], { workspacePath: ws });

    const manifest = JSON.parse(await readFile(del.manifestPath, 'utf8'));
    const sshTarget = join(HOME, '.ssh', 'evil_added_key');
    manifest.files[0].symlinkTarget = sshTarget;
    manifest.files[0].resolvedPathAtDelete = sshTarget;
    await writeFile(del.manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    await assert.rejects(
      trash.restoreFromTrash(del.operationId),
      /Refusing to restore symlink.*credential/i,
    );
  });
});

test('restoreFromTrash REJECTS when resolvedPathAtDelete disagrees with current symlinkTarget resolution (tamper detection)', async () => {
  await withSplitMeloHome(async (ws, outside) => {
    const trash = await freshTrash();
    const gate = await freshGate();
    const externalFile = join(outside, 'tgt.txt');
    const link = join(ws, 'lnk3');
    await writeFile(externalFile, 'x', 'utf8');
    await symlink(externalFile, link);
    const del = await deleteToTrash(gate, trash, [link], { workspacePath: ws });

    // Lie about where the link USED to point at delete time.
    // symlinkTarget still points at the benign external file (so the
    // sensitivity check passes), but resolvedPathAtDelete is tampered
    // to a different (still-benign) path. The mismatch must abort.
    const manifest = JSON.parse(await readFile(del.manifestPath, 'utf8'));
    const fakeOldTarget = join(outside, 'something-else.txt');
    manifest.files[0].resolvedPathAtDelete = fakeOldTarget;
    await writeFile(del.manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    await assert.rejects(
      trash.restoreFromTrash(del.operationId),
      /resolvedPathAtDelete.*does not match current resolution/i,
    );
  });
});

test('restoreFromTrash legacy manifest (no wasSymlink/symlinkTarget) is treated as a file/dir entry (back-compat)', async () => {
  await withSplitMeloHome(async (ws) => {
    const trash = await freshTrash();
    const gate = await freshGate();
    const f = join(ws, 'plain.txt');
    await writeFile(f, 'orig', 'utf8');
    const del = await deleteToTrash(gate, trash, [f], { workspacePath: ws });

    // Strip the new fields from the manifest as if it were written by
    // a previous Phase 1 build.
    const manifest = JSON.parse(await readFile(del.manifestPath, 'utf8'));
    delete manifest.files[0].wasSymlink;
    delete manifest.files[0].symlinkTarget;
    delete manifest.files[0].resolvedPathAtDelete;
    await writeFile(del.manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    const restored = await trash.restoreFromTrash(del.operationId);
    assert.equal(restored.fullyRestored, true);
    assert.equal(await readFile(f, 'utf8'), 'orig');
  });
});

test('restoreFromTrash REJECTS a wasSymlink entry whose symlinkTarget field is missing entirely', async () => {
  await withSplitMeloHome(async (ws, outside) => {
    const trash = await freshTrash();
    const gate = await freshGate();
    const externalFile = join(outside, 'tgt.txt');
    const link = join(ws, 'lnk4');
    await writeFile(externalFile, 'x', 'utf8');
    await symlink(externalFile, link);
    const del = await deleteToTrash(gate, trash, [link], { workspacePath: ws });

    const manifest = JSON.parse(await readFile(del.manifestPath, 'utf8'));
    // wasSymlink stays true but symlinkTarget is wiped — manifest is
    // now incoherent and must be rejected.
    manifest.files[0].symlinkTarget = '';
    await writeFile(del.manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    await assert.rejects(
      trash.restoreFromTrash(del.operationId),
      /missing a symlinkTarget field/i,
    );
  });
});

test('regular-file delete still records wasSymlink:false (back-compat sanity)', async () => {
  await withSplitMeloHome(async (ws) => {
    const trash = await freshTrash();
    const gate = await freshGate();
    const f = join(ws, 'plain.txt');
    await writeFile(f, 'x', 'utf8');
    const del = await deleteToTrash(gate, trash, [f], { workspacePath: ws });
    const manifest = JSON.parse(await readFile(del.manifestPath, 'utf8'));
    assert.equal(manifest.files[0].wasSymlink, false);
    assert.equal(manifest.files[0].symlinkTarget, null);
    assert.equal(manifest.files[0].resolvedPathAtDelete, f);
  });
});

for (const shape of ['file','link']) {
  test('publication guard: link creation failure keeps existing '+shape+' and both referents',async t=>{
    const {createRequire}=await import('node:module');
    const native=createRequire(import.meta.url)('../../build/Release/dirfd_ops.node');
    await withSplitMeloHome(async(ws,outside)=>{
      const trash=await freshTrash(),gate=await freshGate();
      const path=join(ws,'alias'),source=join(outside,'original'),previous=join(outside,'alternate');
      await writeFile(source,'source');await writeFile(previous,'outside');
      await symlink(source,path);
      const del=await deleteToTrash(gate,trash,[path],{workspacePath:ws});
      if(shape==='file')await writeFile(path,'replacement');
      else await symlink(previous,path);
      const original=await lstat(path,{bigint:true});
      const blocked=t.mock.method(native,'symlinkat',()=>{
        throw Object.assign(new Error('cannot create link'),{code:'ENOSPC'});
      });
      await assert.rejects(trash.restoreFromTrash(del.operationId,{overwrite:true}),/cannot create link/);
      assert.equal(blocked.mock.callCount(),1);
      blocked.mock.restore();
      assert.equal((await lstat(path,{bigint:true})).ino,original.ino);
      if(shape==='file')assert.equal(await readFile(path,'utf8'),'replacement');
      else assert.equal(await readlink(path),previous);
      assert.equal((await trash.listTrash())[0].recovery,null);
      const result=await trash.restoreFromTrash(del.operationId,{overwrite:true});
      assert.equal(result.fullyRestored,true);
      assert.equal(await readlink(path),source);
      assert.equal(await readFile(source,'utf8'),'source');
      assert.equal(await readFile(previous,'utf8'),'outside');
      const {readdir}=await import('node:fs/promises');
      assert.deepEqual(await readdir(ws),['alias']);
    });
  });

  test('publication guard: after link exchange, interrupted sync keeps prior '+shape+' and blocks replay',async t=>{
    const fs=(await import('node:fs')).default;
    await withSplitMeloHome(async(ws,outside)=>{
      const trash=await freshTrash(),gate=await freshGate();
      const path=join(ws,'alias'),source=join(outside,'original'),previous=join(outside,'alternate');
      await writeFile(source,'source');await writeFile(previous,'outside');
      await symlink(source,path);
      const del=await deleteToTrash(gate,trash,[path],{workspacePath:ws});
      if(shape==='file')await writeFile(path,'replacement');
      else await symlink(previous,path);
      const dir=await stat(ws),sync=fs.fsyncSync;
      let interrupted=0;
      t.mock.method(fs,'fsyncSync',fd=>{
        const target=fs.fstatSync(fd);
        if(target.dev===dir.dev && target.ino===dir.ino && ++interrupted===1)
          throw Object.assign(new Error('sync failed'),{code:'EIO'});
        return sync(fd);
      });
      await assert.rejects(trash.restoreFromTrash(del.operationId,{overwrite:true}),{code:'FILE_OUTCOME_UNKNOWN',published:true});
      const {recovery}=(await trash.listTrash())[0];
      assert.equal(recovery.target,path);
      assert.equal(await readlink(path),source);
      if(shape==='file')assert.equal(await readFile(recovery.recoveryPath,'utf8'),'replacement');
      else assert.equal(await readlink(recovery.recoveryPath),previous);
      await unlink(path);
      await writeFile(path,'subsequent');
      const reopened=await freshTrash();
      await assert.rejects(reopened.restoreFromTrash(del.operationId,{overwrite:true}),{code:'FILE_OUTCOME_UNKNOWN',recoveryPath:recovery.recoveryPath});
      assert.equal(await readFile(path,'utf8'),'subsequent');
      assert.equal(interrupted,1);
      assert.equal(await readFile(source,'utf8'),'source');
      assert.equal(await readFile(previous,'utf8'),'outside');
    });
  });
}

test('link publication checks both the displaced entry and the intended referent after approval waits',async()=>{
  await withSplitMeloHome(async(ws,outside)=>{
    const trash=await freshTrash(),gate=await freshGate();
    const path=join(ws,'alias'),external=join(outside,'current');
    const left=join(outside,'left'),right=join(outside,'right');
    await writeFile(left,'prior');await writeFile(right,'new');
    await symlink(left,external);
    await symlink(external,path);
    const del=await deleteToTrash(gate,trash,[path],{workspacePath:ws});
    await writeFile(path,'do not overwrite');
    trash._setRestoreSwapHookForTests(async()=>{await unlink(external);await symlink(right,external);});
    await assert.rejects(trash.restoreFromTrash(del.operationId,{overwrite:true}),{code:'FILE_SAFETY_DENIED'});
    assert.equal(await readFile(path,'utf8'),'do not overwrite');
    assert.equal((await trash.listTrash())[0].recovery,null);
    assert.equal(await readFile(left,'utf8'),'prior');
    assert.equal(await readFile(right,'utf8'),'new');
  });
});

test('an occupied dangling link is not an empty slot, and a changed stored link is not a restore source',async()=>{
  await withSplitMeloHome(async(ws,outside)=>{
    const trash=await freshTrash(),gate=await freshGate();
    const path=join(ws,'alias'),external=join(outside,'photo');
    const replacement=join(outside,'not-created');
    await writeFile(external,'existing');
    await symlink(external,path);
    const del=await deleteToTrash(gate,trash,[path],{workspacePath:ws});
    await symlink(replacement,path);
    const skipped=await trash.restoreFromTrash(del.operationId);
    assert.equal(skipped.skipped.length,1);
    assert.equal(await readlink(path),replacement);
    const [entry]=await trash.listTrash();
    const stored=join(entry.opDir,'files',entry.files[0].trashedAs);
    await unlink(stored);
    await symlink('other',stored);
    await assert.rejects(trash.restoreFromTrash(del.operationId,{overwrite:true}),{code:'RESTORE_CHANGED'});
    assert.equal(await readlink(path),replacement);
    assert.equal(await readFile(external,'utf8'),'existing');
  });
});

test('staging a link and failing at the exchange cleans only the staged entry and its marker',async t=>{
  const {_raw}=await import('./dirfdOps.js');
  const {readdir}=await import('node:fs/promises');
  await withSplitMeloHome(async(ws,outside)=>{
    const trash=await freshTrash(),gate=await freshGate();
    const path=join(ws,'alias'),dest=join(outside,'document');
    await writeFile(dest,'destination');
    await symlink(dest,path);
    const del=await deleteToTrash(gate,trash,[path],{workspacePath:ws});
    await writeFile(path,'existing');
    const blocked=t.mock.method(_raw,'publishAt',()=>{
      throw Object.assign(new Error('exchange failed'),{code:'EIO'});
    });
    await assert.rejects(trash.restoreFromTrash(del.operationId,{overwrite:true}),{code:'EIO'});
    assert.equal(blocked.mock.callCount(),1);
    assert.deepEqual(await readdir(ws),['alias']);
    assert.equal(await readFile(path,'utf8'),'existing');
    assert.equal((await trash.listTrash())[0].recovery,null);
    assert.equal(await readFile(dest,'utf8'),'destination');
  });
});

for (const change of ['equal length','append','after isolation','target occupied']) test('delete keeps a newer same-inode edit: '+change,async t=>{
  await withSplitMeloHome(async ws=>{
    const trash=await freshTrash(),gate=await freshGate();
    const file=join(ws,'review.txt');
    await writeFile(file,'saved');
    const writer=await (await import('node:fs/promises')).open(file,'r+');
    const expected=change==='append'?'saved!':'newer';
    try {
      if(change==='after isolation' || change==='target occupied') {
        const raw=(await import('./dirfdOps.js'))._raw;
        const move=raw.publishAt;
        const {writeSync,writeFileSync}=await import('node:fs');
        t.mock.method(raw,'publishAt',(...args)=>{
          const result=move(...args);
          writeSync(writer.fd,'newer',0,'utf8');
          if(change==='target occupied') writeFileSync(file,'another');
          return result;
        },{times:1});
      } else trash._setPostBackupHookForTests(async()=>{
        await writer.write(change==='append'?'!':'newer',change==='append'?5:0,'utf8');
      });
      const result=await deleteToTrash(gate,trash,[file],{workspacePath:ws});
      assert.equal(result.removed.length,0);
      assert.equal(result.failed.length,1);
      assert.equal(await readFile(file,'utf8'),change==='target occupied'?'another':expected);
      const reopened=await freshTrash();
      const record=(await reopened.listTrash()).find(x=>x.operationId===result.operationId);
      assert.equal(await readFile(join(record.opDir,'files',record.files[0].trashedAs),'utf8'),'saved');
      if(change==='target occupied'){
        assert.equal(record.recovery.target,file);
        assert.equal(await readFile(record.recovery.recoveryPath,'utf8'),'newer');
        await assert.rejects(reopened.restoreFromTrash(result.operationId,{overwrite:true}),{code:'FILE_OUTCOME_UNKNOWN'});
        assert.equal(await readFile(file,'utf8'),'another');
      }
    } finally {await writer.close();}
  });
});
