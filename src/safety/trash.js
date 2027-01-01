import { FileIdentityOwner } from './dirfdOps.js';
/**
 * trash.js — safe-delete to a 7-day quarantine area.
 *
 * Layout under $MELO_HOME/.melo-trash/:
 *
 *   .melo-trash/
 *     2026-05-03_<12-char-hash>/         <- one folder per delete operation
 *       manifest.json                    <- restore metadata
 *       files/
 *         <12-char-hash>                 <- one entry per deleted path
 *
 * Each delete operation creates a fresh folder; we never merge into an
 * existing one. The folder name is `<date>_<hash(operationId)>` so a
 * directory listing reads chronologically and operations from the same
 * day stay grouped.
 *
 * The user spec called for "至少保留 7 天，7 天后也不自动永久删除"
 * — `pruneTrashHint()` returns expired entries for the UI to show as
 * "可清理 N 项", but we NEVER delete on a timer. A user must explicitly
 * `purgeTrashEntry(operationId)` to evict.
 *
 * CLAUDE.md §6 compliance: every public function reads `getMeloHome()`
 * synchronously at the top, captures it into a local, and never re-reads
 * env across the awaits below. Background tasks (none in this module
 * yet) MUST follow the same pattern if added later.
 */

import { randomUUID, createHash } from 'node:crypto';
import { copyFileMetadata, publishApprovedFile } from './atomicPublication.js';
import { open, mkdir, rm, writeFile, realpath, lstat, symlink, readdir } from 'node:fs/promises';
import { restoreStamp, checkRestoreRecord, publishRestore, readRestoreRecord, readRestoreSource } from './restoreIntegrity.js';
import { readSync, closeSync as closeFdSync, fstatSync, fsyncSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';

import { getMeloHome } from '../config.js';
import {
  isHardBlockedWrite,
  isHardBlockedDelete,
  classifyPath,
} from './sensitivePaths.js';
import { safeResolvePath } from './pathResolver.js';
import { atomicOpenLeaf, unlinkatChecked, openParentDirFd, splitParentLeaf, _raw, C as DC } from './dirfdOps.js';

const TRASH_DIR_NAME = '.melo-trash';
const activeBatches = new Set();
export const TRASH_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

// Codex ⚪ round 4 (2026-05-03): test-only DI seam — see backup.js
// for the full rationale. Default null = no-op in production.
let _restoreSwapHookForTests = null;
export function _setRestoreSwapHookForTests(hook) {
  _restoreSwapHookForTests = typeof hook === 'function' ? hook : null;
}

// Round 13 follow-up #2 (2026-05-03): test-only seam fired AFTER
// the backup phase captures parent {dev, ino} but BEFORE the final
// unlink loop. Tests inject a parent rmdir+mkdir-different-inode
// here and assert atomicUnlink is refused via the parent {dev, ino}
// cross-check. Default null = no-op in production.
let _postBackupHookForTests = null;
export function _setPostBackupHookForTests(hook) {
  _postBackupHookForTests = typeof hook === 'function' ? hook : null;
}

// Codex C round 5 (2026-05-03): module-private commit helper for the
// no-UI restore path — mirrors backup.js. Re-resolves originalPath
// and verifies it still maps to the expectedReal captured at
// layer (b). Throws FILE_SAFETY_DENIED on mismatch.
async function _commitRestore(originalPath, expectedReal) {
  const fresh = await safeResolvePath(originalPath);
  if (fresh.realPath !== expectedReal) {
    const err = new Error(
      `Path mapping changed between safety check and restore: ` +
      `lexical=${originalPath} approvedReal=${expectedReal} nowReal=${fresh.realPath}`,
    );
    err.code = 'FILE_SAFETY_DENIED';
    throw err;
  }
  return fresh.realPath;
}

// Whitelist for operationId values supplied by the API / UI. Mirrors
// backup.js — Codex C round 1 (2026-05-03) flagged the same path-
// traversal class on the backup side; harden trash for symmetry.
const OPERATION_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
function assertValidOperationId(operationId) {
  if (typeof operationId !== 'string' || !OPERATION_ID_PATTERN.test(operationId)) {
    throw new Error(
      `Invalid operationId: must match ${OPERATION_ID_PATTERN}.`,
    );
  }
}

// Defence-in-depth: even after listTrash() finds a manifest with a
// matching operationId, resolve the candidate dir via realpath and
// assert it sits inside trashRoot before any rm. Catches the case
// where trashRoot itself is a symlink, etc.
async function assertWithinRoot(candidateDir, root) {
  const resolvedRoot = await realpath(root);
  let resolvedCandidate;
  try {
    resolvedCandidate = await realpath(candidateDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new Error(`No trash entry at ${candidateDir}.`);
    }
    throw err;
  }
  if (
    resolvedCandidate !== resolvedRoot &&
    !resolvedCandidate.startsWith(resolvedRoot + sep)
  ) {
    throw new Error(
      `Resolved trash path ${resolvedCandidate} is outside trash root ${resolvedRoot}.`,
    );
  }
}

function trashRoot(meloHome) {
  return join(meloHome, TRASH_DIR_NAME);
}

function todayStamp(now = new Date()) {
  return now.toISOString().slice(0, 10); // YYYY-MM-DD
}

function shortHash(input) {
  return createHash('sha256').update(String(input)).digest('hex').slice(0, 12);
}



// ── safeDeleteToTrash (token-bound, public) ──────────────────────────
//
// Codex C round 4 (2026-05-03): the public delete entrypoint now
// REQUIRES a list of operationTokens issued by gate.requestDelete().
// Each token is committed before any fs op fires; any commit failure
// (TTL expired, symlink swap, replay) aborts the entire batch
// without touching disk. We also re-check isHardBlockedDelete on
// BOTH the lexical input and the commit-resolved real path before
// delegating to the raw worker — defence-in-depth even if a future
// refactor drops a layer.
//
// Phase 2 contract: tools that delete go
//   gate.requestDelete(...) → safeDeleteToTrash({ operationTokens, ctx })
// Tests / setup helpers that don't go through the gate may call
// _unsafeRawDelete() directly is no longer possible (module-private).
//
// Returns the same shape as the legacy raw call:
//   { operationId, folderName, opDir, manifestPath, removed[], failed[] }.
export async function safeDeleteToTrash({ operationTokens, ctx = {} } = {}) {
  const identityOwner = new FileIdentityOwner();
  try {
    if (!Array.isArray(operationTokens) || !operationTokens.length) {
      throw new Error('safeDeleteToTrash requires a non-empty operationTokens[] array.');
    }

    const gate = await import('./fileSafetyGate.js');

    // Atomic commit phase: all-or-nothing. If any token commit throws
    // (mismatch / expired / unknown / wrong-kind), we rethrow before
    // _unsafeRaw touches disk — no partial trash entry is ever
    // produced.
    //
    // Codex D round 6 (2026-05-03): every token MUST be a DELETE
    // token. Without this enforcement, a write/edit/move token from
    // the same chat could be replayed here to skip requestDelete's
    // two-stage filename confirmation.
    //
    // Codex D round 7 (2026-05-03): the actual fs op uses the LEXICAL
    // path the user requested, NOT the realpath. realPath is used
    // only for sensitivity classification and TOCTOU verification.
    // Using the resolvedTarget here was a data-loss bug — for a
    // workspace symlink → outside/file, rm'ing the resolvedTarget
    // deleted the external file the link pointed to and left the
    // symlink behind.
    const lexicalPaths = [];
    const guards = [];
    for (const token of operationTokens) {
      const committed = await gate.commitOperation(token, {
        identityOwner,
        expectedKind: gate.OP_KIND.DELETE,
      });
      // Defence-in-depth: re-check sensitivity on BOTH lexical and
      // resolvedReal RIGHT BEFORE the actual fs op. A future refactor
      // that loosens the gate must not be able to weaken this layer.
      for (const pair of committed.targets) {
        if (
          isHardBlockedDelete(pair.lexical) ||
          isHardBlockedDelete(pair.resolvedReal)
        ) {
          throw new Error(
            `safeDeleteToTrash refuses to delete sensitive path ` +
            `(lexical=${pair.lexical}, real=${pair.resolvedReal}).`,
          );
        }
        lexicalPaths.push(pair.lexical);
        guards.push(committed.assertActive);
      }
    }

    const assertActive = () => { for (const check of guards) check(); };
    assertActive();
    return await _unsafeRawDelete(lexicalPaths, { ...ctx, identityOwner, assertActive });
  } finally {
    identityOwner.close();
    const gate = await import('./fileSafetyGate.js');
    for (const token of operationTokens || []) gate.discardOperationToken(token);
  }
}

// ── _unsafeRawDelete (module-private) ────────────────────────────────
//
// Codex C round 5 (2026-05-03) made this a non-exported helper.
// Production code reaches the trash exclusively through the
// token-bound safeDeleteToTrash() above. This worker is invoked
// only after every commit has already been verified.
//
// Defence-in-depth: the worker itself runs isHardBlockedDelete on
// BOTH the lexical input AND the realpath of every input. Even if
// future refactoring accidentally calls this from inside the same
// module without going through the wrapper, sensitive paths still
// can't reach copyFile + rm.
//
// Move the given paths into the trash quarantine. Files are copied
// first; only after the manifest is written and copies are flushed
// do we unlink the originals. A copy failure aborts the whole op
// before any original is touched.
//
// ctx: { reason?, requestedBy?, chatId?, operationId?, workspacePath? }
// Returns { operationId, folderName, opDir, manifestPath, removed[], failed[] }.
async function _unsafeRawDelete(paths, ctx = {}) {
  const inputs = (Array.isArray(paths) ? paths : [paths]).filter(Boolean);
  if (!inputs.length) {
    throw new Error('safeDeleteToTrash called with no paths.');
  }

  // Codex C round 5 (2026-05-03) defence-in-depth: even though
  // safeDeleteToTrash already vetted these via gate.commitOperation +
  // double-check, the raw worker re-classifies every input on its own.
  // This pins the safety policy to the layer that actually does the
  // rm — any future code path that accidentally reaches _unsafeRawDelete
  // without the wrapper still cannot delete a sensitive target.
  for (const absPath of inputs) {
    if (isHardBlockedDelete(absPath)) {
      throw new Error(
        `_unsafeRawDelete refuses to delete ${absPath} ` +
        `(category: ${classifyPath(absPath)}).`,
      );
    }
    // Also resolve and re-check — catches a symlink whose target is
    // sensitive even though the lexical path looks benign.
    try {
      const resolved = await safeResolvePath(absPath);
      if (isHardBlockedDelete(resolved.realPath)) {
        throw new Error(
          `_unsafeRawDelete refuses to delete ${absPath} ` +
          `(real target ${resolved.realPath} is ${classifyPath(resolved.realPath)}).`,
        );
      }
    } catch (err) {
      // safeResolvePath only throws on unexpected fs errors (not
      // ENOENT/ENOTDIR). Re-throw — caller can't safely proceed.
      if (err && /^_unsafeRawDelete refuses/.test(err.message)) throw err;
      // Don't propagate ENOENT here — let the stat() loop below
      // emit the canonical "source not found" error.
    }
  }

  const meloHome = getMeloHome();
  const root = trashRoot(meloHome);

  // Codex D round 3 (2026-05-03): operationId stored in manifest must
  // pass the same whitelist as restore/purge accept; folder name uses
  // shortHash() so traversal is impossible by construction, but we
  // still defend at write-time so manifests on disk only ever carry
  // well-formed IDs.
  let operationId;
  if (ctx.operationId !== undefined && ctx.operationId !== null) {
    assertValidOperationId(ctx.operationId);
    operationId = ctx.operationId;
  } else {
    operationId = randomUUID();
  }
  const folderName = `${todayStamp()}_${shortHash(operationId)}`;
  const opDir = join(root, folderName);
  const filesDir = join(opDir, 'files');

  ctx.assertActive();
  await mkdir(root, {recursive:true, mode:0o700});
  await mkdir(opDir, {mode:0o700});
  await mkdir(filesDir, {mode:0o700});

  // Round 13 follow-up #2 (2026-05-03): backup phase is now dirfd-bound.
  //   - symlink: read target via _raw.readlinkat(parentdirfd, leaf) —
  //     atomic, no path re-walk; recreate in trash via symlink().
  //   - regular file: atomicOpenLeaf(parent, leaf, O_RDONLY) → read
  //     via fd → write to trash dest. O_NOFOLLOW catches leaf swap
  //     to symlink between sensitivity check and our open.
  //   - directory: REFUSED. Recursive directory delete needs dirfd-
  //     walk to be race-free (no atomic primitive for it), and the
  //     UX/blast radius of "delete this whole tree" warrants a
  //     separate design cycle. Users who need to delete a tree must
  //     either (a) file_delete each entry one at a time, or (b)
  //     use bash (Phase 2D will gate it through bashRiskParser).
  //
  // Capture parent {dev, ino} per entry so the final unlink phase
  // below can cross-check that the parent we're about to unlinkat
  // through is the same parent we backed up from.
  const fileEntries = [];
  const parentInoByPath = new Map();
  for (const absPath of inputs) {
    let lst;
    try {
      lst = await lstat(absPath);
    } catch {
      await rm(opDir, { recursive: true, force: true }).catch(() => {});
      throw new Error(`safeDeleteToTrash: source not found: ${absPath}`);
    }

    if (lst.isDirectory() && !lst.isSymbolicLink()) {
      await rm(opDir, { recursive: true, force: true }).catch(() => {});
      throw new Error(
        `safeDeleteToTrash refuses to delete directory ${absPath}: ` +
        `recursive directory delete is not yet supported in the round-13 ` +
        `dirfd model (no atomic dirfd-walk primitive). Delete entries ` +
        `one at a time via file_delete, or use bash (Phase 2D gate).`,
      );
    }

    const trashedAs = shortHash(`${absPath}:${Date.now()}:${Math.random()}`);
    const dest = join(filesDir, trashedAs);
    const [parent, leaf] = splitParentLeaf(absPath);

    // Validate the parent through a dirfd probe; identityOwner captures the
    // identity used for the later unlink cross-check.
    let probefd;
    try {
      probefd = openParentDirFd(parent);
      fstatSync(probefd);
    } catch (err) {
      await rm(opDir, { recursive: true, force: true }).catch(() => {});
      throw new Error(
        `safeDeleteToTrash: cannot open parent ${parent} of ${absPath}: ${err.message}`,
      );
    } finally {
      if (probefd != null) try { closeFdSync(probefd); } catch {}
    }
    const identity = ctx.identityOwner.capture(absPath);
    parentInoByPath.set(absPath, identity);

    if (lst.isSymbolicLink()) {
      // Read the symlink target atomically through the parent dirfd.
      // _raw.readlinkat does not follow the link (it returns the link's
      // contents as bytes), so the parent dir lookup is the only
      // syscall step we need to defend.
      let pdfd;
      let targetString;
      try {
        pdfd = openParentDirFd(parent);
        identity.assertEntry(pdfd);
        targetString = _raw.readlinkat(pdfd, leaf);
      } catch (err) {
        await rm(opDir, { recursive: true, force: true }).catch(() => {});
        throw new Error(`safeDeleteToTrash: readlinkat failed for ${absPath}: ${err.message}`);
      } finally {
        if (pdfd != null) try { closeFdSync(pdfd); } catch {}
      }
      await symlink(targetString, dest);
      let resolvedAtDelete = absPath;
      try {
        const r = await safeResolvePath(absPath);
        resolvedAtDelete = r.realPath;
      } catch {}
      fileEntries.push({
        originalPath: absPath,
        trashedAs,
        wasSymlink: true,
        wasDirectory: false,
        symlinkTarget: targetString,
        resolvedPathAtDelete: resolvedAtDelete,
        size: null,
        sha256: null,
      });
    } else {
      // Regular file: atomicOpenLeaf with O_RDONLY (O_NOFOLLOW added
      // automatically) so a leaf swapped to symlink during the gap
      // between sensitivity check and now is rejected (ELOOP). Read
      // via fd, sha256 the buffer in-memory, then writeFile to trash.
      let openLeaf;
      try {
        openLeaf = await atomicOpenLeaf(parent, leaf, DC.O_RDONLY, 0o644, identity);
      } catch (err) {
        await rm(opDir, { recursive: true, force: true }).catch(() => {});
        throw new Error(
          `safeDeleteToTrash: atomicOpenLeaf failed for ${absPath}: ${err.message}` +
          (err.code === 'ELOOP'
            ? ' (target became a symlink — O_NOFOLLOW)'
            : ''),
        );
      }
      try {
        const fileStat = fstatSync(openLeaf.leafFd);
        // Read full content via the fd we just opened.
        const buf = Buffer.allocUnsafe(fileStat.size);
        let total = 0;
        while (total < fileStat.size) {
          const n = readSync(openLeaf.leafFd, buf, total, fileStat.size - total, total);
          if (n === 0) break;
          total += n;
        }
        const end=fstatSync(openLeaf.leafFd,{bigint:true});
        if (total!==fileStat.size || end.size!==BigInt(total) || end.ctimeNs!==identity.original.ctimeNs) {
          throw new Error('File changed during backup; deletion stopped.');
        }
        const finalBuf = buf.subarray(0, total);
        const saved = await open(dest,'wx+',0o600);
        let metadataStamp;
        try {
          await saved.writeFile(finalBuf);
          copyFileMetadata(openLeaf.leafFd,saved.fd,end);
          await saved.sync();
          metadataStamp = restoreStamp(fstatSync(saved.fd,{bigint:true}));
        } finally { await saved.close(); }
        const sha = createHash('sha256').update(finalBuf).digest('hex');
        fileEntries.push({
          originalPath: absPath,
          trashedAs,
          wasSymlink: false,
          wasDirectory: false,
          symlinkTarget: null,
          resolvedPathAtDelete: absPath,
          size: fileStat.size,
          sha256: sha, metadataStamp,
        });
      } finally {
        openLeaf.closeLeaf();
      }
    }
  }

  const now = new Date();
  const manifest = {
    operationId,
    deletedAt: now.toISOString(),
    expiresAfter: new Date(now.getTime() + TRASH_RETENTION_MS).toISOString(),
    requestedBy: ctx.requestedBy || 'agent',
    chatId: ctx.chatId || null,
    originalPaths: inputs.map(String),
    files: fileEntries,
    moved: [],
    reason: ctx.reason || null,
    workspacePath: ctx.workspacePath || null,
    restorable: true,
  };

  await writeFile(
    join(opDir, 'manifest.json'),
    JSON.stringify(manifest, null, 2),
    {flag:'wx',mode:0o600,flush:true},
  );
  activeBatches.add(operationId);
  try {
    const initial = readRestoreRecord(root,folderName);
    for (const dir of [join(initial.opDir,'files'),initial.opDir,dirname(initial.opDir)]) {
      const fd=openParentDirFd(dir);
      try { fsyncSync(fd); } finally { closeFdSync(fd); }
    }

    if (_postBackupHookForTests) {
      try { await _postBackupHookForTests({ inputs, fileEntries, parentInoByPath }); } catch {}
    }

    // If revoked during backup, no originals were removed. Roll back only
    // this operation's freshly allocated staging area. After unlinking starts
    // keep the backup and report each remaining failed entry individually.
    try { ctx.assertActive(); }
    catch (error) {
      if (ctx.operationId == null) await rm(opDir, { recursive:true, force:true }).catch(() => {});
      throw error;
    }

    // Only a durable acknowledgement makes an entry eligible for restoration.
    // Check the entire batch before the first change, then recheck each move.
    let persisted = initial;
    const removed = [], failed = [];
    const verify = entry => {
      checkRestoreRecord(persisted);
      if (persisted.operationId!==operationId || JSON.stringify(persisted.files)!==JSON.stringify(fileEntries)) {
        throw new Error('Trash manifest changed; deletion stopped.');
      }
      const identity=parentInoByPath.get(entry.originalPath);
      identity.assertCurrent();
      readRestoreSource(join(persisted.opDir,'files'),entry,entry.trashedAs,Infinity,{link:entry.wasSymlink});
      return identity;
    };
    let stopped;
    try {
      for (const entry of fileEntries) {
        const identity = verify(entry);
        const current = await lstat(entry.originalPath,{bigint:true});
        if (current.ctimeNs!==identity.original.ctimeNs || current.nlink!==1n) throw new Error('File changed since backup.');
      }
    } catch (error) { stopped = error; }
    for (const entry of fileEntries) {
      let moved = false;
      try {
        if (stopped) throw stopped;
        const [parent,leaf]=splitParentLeaf(entry.originalPath);
        const identity=verify(entry);
        ctx.assertActive();
        if (entry.wasSymlink) await unlinkatChecked(parent,leaf,identity);
        else removeSavedVersion(parent,leaf,identity,entry,ctx.assertActive,persisted.opDir);
        moved = true;
        const fd = openParentDirFd(parent);
        try { fsyncSync(fd); } finally { closeFdSync(fd); }
        manifest.moved.push(entry.trashedAs);
        saveProgress(persisted,manifest);
        persisted=readRestoreRecord(root,folderName);
        if (JSON.stringify(persisted.moved)!==JSON.stringify(manifest.moved)) throw new Error('Trash progress changed.');
        removed.push(entry.originalPath);
      } catch (err) {
        failed.push({
          path:entry.originalPath,
          ...(moved && {published:true,recoveryPath:join(filesDir,entry.trashedAs)}),
          ...(err?.recoveryPath && {recoveryPath:err.recoveryPath}),
          error:err?.message || String(err),
        });
        stopped = new Error('Batch interrupted. No further files moved.');
      }
    }

    return {
      operationId,
      folderName,
      opDir,
      manifestPath: join(opDir, 'manifest.json'),
      removed,
      failed,
    };
  } finally { activeBatches.delete(operationId); }
}

function saveProgress(previous,manifest) {
  const pin = new FileIdentityOwner();
  try {
    const current = pin.capture(join(previous.opDir,'manifest.json'));
    publishApprovedFile(current,Buffer.from(JSON.stringify(manifest,null,2)),()=>checkRestoreRecord(previous));
  } finally { pin.close(); }
}

// Read the pinned file from offset zero, independently of its current
// cursor. Verify the entire backup again after isolating the live entry.
function matchesBackup(fd,entry) {
  const hash=createHash('sha256');
  const block=Buffer.allocUnsafe(Math.min(entry.size,65536));
  for (let offset=0;offset<entry.size;) {
    const read=readSync(fd,block,0,Math.min(block.length,entry.size-offset),offset);
    if (!read) return false;
    hash.update(block.subarray(0,read));
    offset+=read;
  }
  return hash.digest('hex')===entry.sha256;
}

// Use the same on-disk review marker as restore. The original location
// and its sibling conflict copy must survive a cold restart together.
function retainConflict(directory,target,stage) {
  const parent=openParentDirFd(directory);
  let fd;
  try {
    fd=_raw.openat(parent,'restore.pending.json',DC.O_WRONLY|DC.O_CREAT|DC.O_EXCL|DC.O_NOFOLLOW,0o600);
    writeFileSync(fd,JSON.stringify({target,stage}));
    fsyncSync(fd);
    fsyncSync(parent);
  } finally {
    if (fd!=null) closeFdSync(fd);
    closeFdSync(parent);
  }
}

function removeSavedVersion(parent,leaf,identity,entry,assertActive,directory) {
  const dir=openParentDirFd(parent);
  const stage='.melo-publish-'+randomUUID()+'.tmp';
  let fd;
  const changed=()=>Object.assign(new Error('File changed after backup. Review the current file before deleting.'),{code:'ESTALE'});
  const version=()=>fstatSync(fd,{bigint:true});
  try {
    identity.assertEntry(dir);
    fd=_raw.openat(dir,leaf,DC.O_RDONLY|DC.O_NONBLOCK|DC.O_NOFOLLOW);
    identity.assertOpened(fd);
    const before=version();
    if (!before.isFile() || before.nlink!==1n || before.ctimeNs!==identity.original.ctimeNs ||
        before.size!==BigInt(entry.size) || !matchesBackup(fd,entry)) throw changed();
    assertActive();
    // The native operation checks the original descriptor, ctime and
    // parent again. Move exclusively before unlinking. If a concurrent
    // writer changes the pinned file, never discard their new bytes.
    _raw.publishAt(dir,parent,leaf,fd,before.ctimeNs,stage,-1,0n);
    try {
      const staged=version();
      if (staged.size!==before.size || staged.mtimeNs!==before.mtimeNs || !matchesBackup(fd,entry)) throw changed();
      assertActive();
      _raw.discardAt(dir,stage,fd,staged.ctimeNs);
    } catch (error) {
      try {
        _raw.publishAt(dir,parent,stage,fd,version().ctimeNs,leaf,-1,0n);
      } catch {
        // An independent creation now owns the target. Do not replace it.
        let markerError;
        try { retainConflict(directory,entry.originalPath,stage); }
        catch (failure) { markerError=failure; }
        throw Object.assign(new Error('Review the changed file beside the original: '+stage,{cause:markerError}),{recoveryPath:stage});
      }
      throw error;
    }
  } finally {
    if (fd!=null) closeFdSync(fd);
    closeFdSync(dir);
  }
}

// ── listTrash ────────────────────────────────────────────────────────
//
// Returns all trash entries newest-first. Each entry is the parsed
// manifest plus `folderName` for resolving on-disk paths.
export async function listTrash() {
  const meloHome = getMeloHome();
  const root = trashRoot(meloHome);

  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }

  const out = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const record = readRestoreRecord(root,entry.name);
      if (!entry.name.endsWith('_'+shortHash(record.operationId))) continue;
      if (Object.hasOwn(record,'moved')) {
        // Historical manifests have no progress field. New ones can represent
        // only a confirmed prefix. Never reconstruct it from path absence.
        const {moved,files}=record;
        if (!Array.isArray(moved) || !Array.isArray(files) || moved.length>files.length ||
            moved.some((name,i)=>typeof name!=='string' || name!==files[i].trashedAs)) continue;
        if (moved.length<files.length) {
          record.unmoved = files.slice(moved.length).map(row=>row.originalPath);
          if (!moved.length) record.restorable = Boolean(record.recovery);
          else {
            record.files = files.slice(0,moved.length);
            record.originalPaths = record.files.map(row=>row.originalPath);
          }
        }
      }
      if (activeBatches.has(record.operationId)) record.restorable = false;
      out.push({...record,folderName:entry.name});
    } catch {
      // Missing/corrupt manifest → skip; UI can offer "purge orphans"
      // from a future admin button.
    }
  }
  out.sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt)));
  return out;
}

// ── restoreFromTrash ─────────────────────────────────────────────────
//
// Copy files back to their originalPaths. By default, refuses to
// overwrite a path that already exists at the destination — the user
// might have created a new file at that spot since the delete and we
// don't want to silently clobber it. Pass { overwrite: true } to
// override.
//
// On full success (all entries restored, none skipped) the trash
// folder is removed. If anything was skipped, the folder stays so a
// retry is possible.
export async function restoreFromTrash(operationId, opts = {}) {
  const identityOwner = new FileIdentityOwner();
  try {
    assertValidOperationId(operationId);

    const meloHome = getMeloHome();
    const all = await listTrash();
    const target = all.find(x => x.operationId === operationId);
    if (!target) {
      throw new Error(`No trash entry with operationId=${operationId}.`);
    }
    if (!target.restorable) {
      throw new Error(`Trash entry is marked non-restorable.`);
    }

    const root = trashRoot(meloHome);
    const opDir = target.opDir;
    checkRestoreRecord(target,opts.expectedVersion);
    await assertWithinRoot(opDir, root);
    const filesDir = join(opDir, 'files');

    // Round 13 (2026-05-03): parent inode anchor captured via dirfd
    // probe; final fs op binds parent through openat/unlinkat.
    const expectedRealByLexical = new Map();
    const linkTargets = new Map();
    const parentInoByLexical = new Map();
    for (const entry of target.files) {
      const { realPath, hasSymlinkInChain } = await safeResolvePath(entry.originalPath);
      if (
        isHardBlockedWrite(entry.originalPath) ||
        isHardBlockedWrite(realPath)
      ) {
        const lexCat = classifyPath(entry.originalPath);
        const realC = classifyPath(realPath);
        throw new Error(
          `Refusing to restore to ${entry.originalPath} ` +
          (hasSymlinkInChain ? `(real target: ${realPath}) ` : '') +
          `— manifest target classified as ${lexCat}/${realC}.`,
        );
      }
      expectedRealByLexical.set(entry.originalPath, realPath);

      // Codex C round 8 (2026-05-03): wasSymlink entries need an extra
      // sensitivity check on the symlinkTarget itself — otherwise a
      // tampered manifest could redirect us to recreate a symlink
      // pointing at /etc/hosts / ~/.ssh / etc. The originalPath check
      // above protects the LINK location; this protects the LINK's
      // TARGET. Both must be safe before we rebuild.
      if (entry.wasSymlink) {
        if (typeof entry.symlinkTarget !== 'string' || !entry.symlinkTarget) {
          throw new Error(
            `Refusing to restore symlink ${entry.originalPath}: ` +
            `manifest is missing a symlinkTarget field.`,
          );
        }
        // Relative targets resolve from the original parent, not the trash.
        const targetPath = entry.symlinkTarget.startsWith('/') ? entry.symlinkTarget :
          join(dirname(entry.originalPath),entry.symlinkTarget);
        const targetResolved = await safeResolvePath(targetPath);
        linkTargets.set(entry,{path:targetPath,real:targetResolved.realPath});
        if (
          isHardBlockedWrite(entry.symlinkTarget) ||
          isHardBlockedWrite(targetResolved.realPath)
        ) {
          const targetCat = classifyPath(entry.symlinkTarget);
          const realC = classifyPath(targetResolved.realPath);
          throw new Error(
            `Refusing to restore symlink ${entry.originalPath} → ` +
            `${entry.symlinkTarget} (real target: ${targetResolved.realPath}) ` +
            `— symlink target classified as ${targetCat}/${realC}.`,
          );
        }
        // Manifest-tamper detection: resolvedPathAtDelete must still
        // match the freshly-resolved target. A mismatch means either
        // the symlinkTarget field was modified (attack) OR the
        // outside-world filesystem moved (legit, but require explicit
        // user confirmation rather than silent restore).
        if (
          typeof entry.resolvedPathAtDelete === 'string' &&
          entry.resolvedPathAtDelete !== targetResolved.realPath
        ) {
          throw new Error(
            `Refusing to restore symlink ${entry.originalPath}: ` +
            `manifest resolvedPathAtDelete=${entry.resolvedPathAtDelete} ` +
            `does not match current resolution ${targetResolved.realPath} ` +
            `of symlinkTarget=${entry.symlinkTarget}.`,
          );
        }
      }

      // After sensitivity passes, capture parent inode via a dirfd
      // probe (race detection at the final fs op).
      const parentDir = dirname(entry.originalPath);
      let probefd;
      try {
        probefd = openParentDirFd(parentDir);
        fstatSync(probefd);
        parentInoByLexical.set(entry.originalPath, identityOwner.capture(entry.originalPath));
      } catch (err) {
        throw new Error(
          `Refusing to restore ${entry.originalPath}: cannot open parent ` +
          `${parentDir}: ${err.message}.`,
        );
      } finally {
        if (probefd != null) try { closeFdSync(probefd); } catch {}
      }
    }

    // Check every file and link before publishing the first member. Retain
    // identities only, not the contents of an entire multi-file deletion.
    const sources = new Map();
    for (const entry of target.files) {
      if (entry.wasDirectory) continue;
      const {read,version} = readRestoreSource(filesDir,entry,entry.trashedAs,Infinity,{link:linkTargets.has(entry)});
      sources.set(entry,{read,version});
    }

    // Layer (c)+(d): optional UI approval, then atomic commit. Codex C
    // round 5 (2026-05-03): no-UI path now uses module-private
    // _commitRestore (no gate token mint exposure). UI path still
    // uses gate.requestWrite + gate.commitOperation. Both paths
    // operate on the commit-issued resolvedTarget, never on the
    // lexical entry.originalPath.
    const wantsUi = Boolean(opts.sseEmitter && opts.chatId);
    const gate = wantsUi ? await import('./fileSafetyGate.js') : null;

    const restored = [];
    const skipped = [];
    for (const entry of target.files) {
      // The named entry, including a dangling link, occupies the slot.
      const parentSnapshot = parentInoByLexical.get(entry.originalPath);
      const exists = parentSnapshot.existed;
      if (exists && !opts.overwrite) {
        skipped.push({ path: entry.originalPath, reason: 'already exists' });
        continue;
      }

      // Codex ⚪ round 4 (2026-05-03): test-only swap seam, fired
      // per-entry between the layer-(b) sensitivity check and this
      // entry's commit. Lets integration tests prove the commit
      // catches an inserted swap. No-op in production.
      if (_restoreSwapHookForTests) {
        await _restoreSwapHookForTests({
          originalPath: entry.originalPath,
          expectedReal: expectedRealByLexical.get(entry.originalPath),
        });
      }

      let resolvedTarget;
      let assertActive = () => opts.signal?.throwIfAborted();
      if (wantsUi) {
        const ui = await gate.requestWrite({
          path: entry.originalPath,
          chatId: opts.chatId,
          sseEmitter: opts.sseEmitter,
          signal: opts.signal,
          workspacePath: opts.workspacePath,
          isCreate: !exists,
          contentSize: entry.size ?? null,
          newHash: entry.sha256 || null,
        });
        opts.onApproved?.();
        // Codex D round 6 (2026-05-03): enforce kind.
        const committed = await gate.commitOperation(ui.operationToken, {
          identityOwner,
          expectedKinds: [gate.OP_KIND.WRITE_NEW, gate.OP_KIND.WRITE_OVERWRITE],
        });
        resolvedTarget = committed.resolvedTarget;
        assertActive = committed.assertActive;
      } else {
        // No-UI path: module-private atomic re-resolve, no gate token mint.
        resolvedTarget = await _commitRestore(
          entry.originalPath,
          expectedRealByLexical.get(entry.originalPath),
        );
      }

      // Authorizing a name must not implicitly authorize a redirection
      // while the client was waiting for file permission.
      const link = linkTargets.get(entry);
      if (link) await _commitRestore(link.path,link.real);
      checkRestoreRecord(target);
      if (entry.wasDirectory) {
        // Round 13 follow-up #2 (2026-05-03): directory restore is
        // refused along with directory delete. Legacy manifests
        // (pre-round-13-followup-2) may contain wasDirectory entries;
        // they're surfaced as DIR_RESTORE_DISABLED so the user knows
        // to recreate manually (or via bash + Phase 2D gate).
        throw new Error(
          `DIR_RESTORE_DISABLED: directory restore at ${entry.originalPath} ` +
          `is refused — recursive directory ops need dirfd-walk semantics ` +
          `not yet implemented in melo's atomic ops layer. Use file_mkdir + ` +
          `file_write per-entry, or bash (with Phase 2D safety gate).`,
        );
      } else {
        // A restored link replaces the lexical entry, never its referent.
        if (resolvedTarget !== (entry.wasSymlink ? expectedRealByLexical.get(entry.originalPath) : parentSnapshot.path)) {
          throw new Error('Restore target changed after approval.');
        }
        assertActive();
        publishRestore({record:target,identity:parentSnapshot,source:sources.get(entry),assertActive});
        restored.push(parentSnapshot.path);
      }
    }

    const fullyRestored = skipped.length === 0;
    if (fullyRestored && target.unmoved?.length) {
      // A crash could have happened after a move but before acknowledgement.
      // Keep those backups for inspection and retire the restored prefix.
      const raw=readRestoreRecord(root,target.folderName);
      checkRestoreRecord(raw,target.restoreVersion);
      const {opDir:directory,restoreVersion,recovery,...manifest}=raw;
      saveProgress(raw,{...manifest,restorable:false});
    } else if (fullyRestored && opts.purgeAfterRestore !== false) {
      checkRestoreRecord(target);
      await rm(opDir, { recursive: true, force: true });
    }
    // Codex C round 4 (2026-05-03): expose both lexical and resolved
    // paths per restored entry so the UI / Phase 2 caller can reason
    // about symlink aliases. `restored` (resolved real paths) stays
    // first-class for back-compat.
    return {
      restored,
      skipped,
      fullyRestored,
      originalPaths: target.files.map(f => f.originalPath),
      hasSymlinks: target.files
        .map(f => expectedRealByLexical.get(f.originalPath) !== f.originalPath),
    };
  } finally { identityOwner.close(); }
}

// ── purgeTrashEntry ──────────────────────────────────────────────────
//
// Manual eviction. Called by the UI's "delete forever" button on a
// trash row. The user spec is explicit that this never auto-fires.
export async function purgeTrashEntry(operationId) {
  assertValidOperationId(operationId);
  const all = await listTrash();
  const target = all.find(x => x.operationId === operationId);
  if (!target) {
    throw new Error(`No trash entry with operationId=${operationId}.`);
  }
  const meloHome = getMeloHome();
  const root = trashRoot(meloHome);
  const opDir = join(root, target.folderName);
  await assertWithinRoot(opDir, root);
  await rm(opDir, { recursive: true, force: true });
  return { purged: target.folderName };
}

// ── pruneTrashHint ───────────────────────────────────────────────────
//
// Reports entries past the 7-day retention so the UI can show
// "可清理 N 项" + a manual cleanup button. Never deletes anything.
export async function pruneTrashHint(now = new Date()) {
  const all = await listTrash();
  const expired = [];
  for (const entry of all) {
    if (!entry.expiresAfter) continue;
    if (new Date(entry.expiresAfter).getTime() <= now.getTime()) {
      expired.push({
        operationId: entry.operationId,
        folderName: entry.folderName,
        deletedAt: entry.deletedAt,
        expiresAfter: entry.expiresAfter,
        originalPaths: entry.originalPaths,
      });
    }
  }
  return { expired };
}

// Test seam.
export const _trashRoot = trashRoot;
