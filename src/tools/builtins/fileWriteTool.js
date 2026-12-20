import { FileIdentityOwner } from '../../safety/dirfdOps.js';
import {missingWorkspaceResult} from '../workspace.js';
import { isUtf8 } from 'node:buffer';
import { publishApprovedFile } from '../../safety/atomicPublication.js';
import { filePublicationFailure } from '../filePublicationResult.js';
// Hold the pre-read identity through approval, stale-content check and backup.
// Only a complete, synced file can replace that exact version.

import { createHash } from 'node:crypto';
import { readSync, fstatSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

import {
  requestWrite,
  commitOperation,
  precheckHardBlockedWrite,
  OP_KIND,
} from '../../safety/fileSafetyGate.js';
import {
  snapshotBeforeWrite,
  recordAfterDiff,
} from '../../safety/backup.js';
import {
  atomicOpenLeaf,
  openParentDirFd,
  splitParentLeaf,
  C as DC,
} from '../../safety/dirfdOps.js';
import { closeSync as closeFdSync } from 'node:fs';

let _postCommitHookForTests = null;
export function _setPostCommitHookForTests(hook) {
  _postCommitHookForTests = typeof hook === 'function' ? hook : null;
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function readFromStartFd(fd) {
  const st = fstatSync(fd);
  if (st.size === 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(st.size);
  let total = 0;
  while (total < st.size) {
    const bytesRead = readSync(fd, buf, total, st.size - total, total);
    if (bytesRead === 0) throw new Error('Incomplete file read.');
    total += bytesRead;
  }
  return buf.subarray(0, total);
}

function buildDiffPreview(oldText, newText) {
  const oldLines = oldText.split('\n');
  const newLines = newText.split('\n');
  const out = [];
  out.push(`--- old (${oldLines.length} lines, ${oldText.length} bytes)`);
  out.push(`+++ new (${newLines.length} lines, ${newText.length} bytes)`);
  out.push('--- BEGIN OLD ---');
  out.push(...oldLines.slice(0, 40));
  if (oldLines.length > 40) out.push(`... (${oldLines.length - 40} more lines)`);
  out.push('--- BEGIN NEW ---');
  out.push(...newLines.slice(0, 40));
  if (newLines.length > 40) out.push(`... (${newLines.length - 40} more lines)`);
  return out.join('\n');
}

function fetchParentInoIdent(parentDir) {
  // Open parent as dirfd (O_DIRECTORY|O_NOFOLLOW so a symlinked
  // parent throws ELOOP), fstat to capture {dev, ino}, close.
  let dirfd;
  try {
    dirfd = openParentDirFd(parentDir);
  } catch (err) {
    return { ok: false, error: err };
  }
  try {
    const st = fstatSync(dirfd);
    return { ok: true, dev: st.dev, ino: st.ino };
  } catch (err) {
    return { ok: false, error: err };
  } finally {
    try { closeFdSync(dirfd); } catch {}
  }
}

export const fileWriteTool = {
  id: 'file_write',
  name: 'File Write',
  description:
    'Create a new file or overwrite an existing file with the given content. ' +
    'The parent directory must already exist and must be a regular directory (not a symlink) — ' +
    'this tool does NOT create parent directories. Use file_mkdir to create each missing parent dir ' +
    'one component at a time (each gets its own approval). ' +
    'The user sees a confirmation dialog with a content/diff preview; nothing is written to disk before approval. ' +
    'A backup of the previous file (if any) is taken so the change can be rolled back.',
  category: 'filesystem',
  requiresPermission: true,
  permissionGate: 'file-safety', // One operation-specific prompt; executor still enforces explicit deny rules.
  isConcurrencySafe: false,
  // Self-description (tools/tool.js); see that file for the fallback tables.
  capability: 'writeFiles',
  needsWorkspace: true,
  uiModule: 'files',
  inputKeys: ['path'],
  parametersSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Absolute or workspace-relative path to write.',
      },
      content: {
        type: 'string',
        description: 'Full file content to write.',
      },
    },
    required: ['path', 'content'],
  },
  examples: [
    {
      path: 'src/utils/helpers.js',
      content: 'export function clamp(n, min, max) {\n  return Math.min(Math.max(n, min), max);\n}\n',
    },
  ],

  async run(args, context = {}) {
    const identityOwner = new FileIdentityOwner();
    try {
      const { path: filePath, content } = args;
      const { workspacePath, sseEmitter, signal, chatId } = context;

      if (typeof content !== 'string' || !content.isWellFormed() || content.includes('\0')) {
        return { ok: false, output: 'content must be a string.', error: 'INVALID_CONTENT' };
      }

      if (typeof filePath !== 'string' || !filePath.trim() || !filePath.isWellFormed() || filePath.includes('\0')) {
        return { ok:false,error:'INVALID_PATH',output:'A valid file path is required.' };
      }
      const missingWorkspace = missingWorkspaceResult(workspacePath);
      if (missingWorkspace) return missingWorkspace;

      const absPath = isAbsolute(filePath)
        ? filePath
        : resolve(workspacePath, filePath);

      // ── 1. Sensitivity pre-check ───────────────────────────────────────
      const precheck = await precheckHardBlockedWrite(absPath);
      if (precheck.blocked) {
        return {
          ok: false,
          output: precheck.denyReason,
          error: 'DENIED',
          meta: { executionStarted: false, denied: true, category: precheck.category },
        };
      }

      const isCreate = !precheck.exists;
      const realPath = precheck.realPath;
      const [parentDir, leafName] = splitParentLeaf(realPath);

      // ── 2. Parent dir must exist + be a regular directory ─────────────
      // openParentDirFd uses O_DIRECTORY|O_NOFOLLOW so a symlinked
      // parent throws ELOOP, a missing parent throws ENOENT, a
      // non-dir throws ENOTDIR — all surface as PARENT_*. We capture
      // {dev, ino} for cross-check in step 5 (catches "parent dir
      // entirely replaced between precheck and open").
      const parentIdent = fetchParentInoIdent(parentDir);
      if (!parentIdent.ok) {
        const err = parentIdent.error;
        if (err.code === 'ELOOP') {
          return {
            ok: false,
            output: `Parent directory ${parentDir} is a symlink — refusing to write under symlinked parent.`,
            error: 'PARENT_NOT_DIR',
          };
        }
        if (err.code === 'ENOENT') {
          return {
            ok: false,
            output: `Parent directory ${parentDir} does not exist. Create it first via file_mkdir.`,
            error: 'PARENT_NOT_FOUND',
          };
        }
        if (err.code === 'ENOTDIR') {
          return {
            ok: false,
            output: `Parent ${parentDir} is not a directory.`,
            error: 'PARENT_NOT_DIR',
          };
        }
        return {
          ok: false,
          output: `Cannot open parent directory ${parentDir}: ${err.message}`,
          error: err.message,
        };
      }
      const identity = identityOwner.capture(realPath);
      const parentInoAtPrecheck = parentIdent.ino;
      const parentDevAtPrecheck = parentIdent.dev;

      // ── 3. Pre-approval read (overwrite only) ─────────────────────────
      // atomicOpenLeaf opens parent + openat leaf with O_NOFOLLOW.
      // ELOOP if leaf became a symlink, ENOENT if the file is gone.
      // The fd is closed inside this block; preReadInoIdent records
      // the inode the user is about to review.
      let oldBuffer = Buffer.alloc(0);
      let preReadInoIdent = null;
      if (!isCreate) {
        let preLeaf;
        try {
          preLeaf = await atomicOpenLeaf(parentDir, leafName, DC.O_RDONLY, 0o644, identity);
        } catch (err) {
          if (err.code === 'ELOOP') {
            return {
              ok: false,
              output: `Target ${realPath} became a symlink between precheck and read — kernel refused via O_NOFOLLOW.`,
              error: 'COMMIT_FAILED',
              meta: { lexicalPath: absPath, realPath, raceKind: 'symlink-eloop' },
            };
          }
          if (err.code === 'ENOENT') {
            return {
              ok: false,
              output: `Target ${realPath} disappeared between precheck and read.`,
              error: 'COMMIT_FAILED',
              meta: { lexicalPath: absPath, realPath, raceKind: 'enoent' },
            };
          }
          if (err.code === 'EISDIR') {
            return {
              ok: false,
              output: `Refusing to overwrite directory ${realPath} with file content.`,
              error: 'TARGET_IS_DIR',
            };
          }
          return { ok: false, output: `Open error: ${err.message}`,
          error: err.code === 'FILE_SAFETY_DENIED' ? 'COMMIT_FAILED' : err.message,
          meta: { raceKind: err.raceKind } };
        }
        try {
          oldBuffer = readFromStartFd(preLeaf.leafFd);
          preReadInoIdent = { ino: preLeaf.leafStat.ino, dev: preLeaf.leafStat.dev };
        } finally {
          preLeaf.closeLeaf();
        }
      }

      if (!isUtf8(oldBuffer) || oldBuffer.includes(0)) {
        return { ok:false,error:'INVALID_CONTENT',output:'Text editing requires a complete UTF-8 file.' };
      }
      const oldContent = oldBuffer.toString('utf8');
      const oldHash = isCreate ? null : sha256(oldContent);
      const newHash = sha256(content);
      const diffPreview = isCreate ? null : buildDiffPreview(oldContent, content);

      // ── 4. UI approval — until this returns, ZERO disk side-effect ────
      let approved;
      try {
        approved = await requestWrite({
          path: absPath,
          chatId,
          sseEmitter,
          signal,
          workspacePath,
          baseDir: workspacePath,
          isCreate,
          contentSize: content.length,
          contentPreview: isCreate ? content.slice(0, 4000) : null,
          oldHash,
          newHash,
          diffPreview,
        });
      } catch (err) {
        return {
          ok: false,
          output: err.message,
          error: err.code === 'FILE_SAFETY_DENIED' ? 'DENIED' : err.code === 'PERMISSION_NO_SURFACE' ? err.code : 'GATE_ERROR',
          meta: { executionStarted: false, denied: ['FILE_SAFETY_DENIED', 'PERMISSION_NO_SURFACE'].includes(err.code) },
        };
      }

      // ── 5. Commit verifies lexical→real mapping unchanged ────────────
      let committed;
      try {
        committed = await commitOperation(approved.operationToken, {
          identityOwner,
          expectedKinds: [OP_KIND.WRITE_NEW, OP_KIND.WRITE_OVERWRITE],
        });
      } catch (err) {
        return {
          ok: false,
          output: `Atomic commit failed: ${err.message}`,
          error: err.raceKind === 'create-eexist' ? 'STALE_CONTENT' : 'COMMIT_FAILED',
          meta: { raceKind: err.raceKind },
        };
      }

      if (_postCommitHookForTests) {
        try { await _postCommitHookForTests({ realPath, isCreate, lexicalPath: absPath }); } catch {}
      }

      committed.assertActive();
      let openLeaf;
      try {
        if (isCreate) {
          identity.assertCurrent();
          if (identity.existed) throw Object.assign(new Error('Target appeared before approval.'),{code:'EEXIST'});
        } else {
          openLeaf = await atomicOpenLeaf(parentDir,leafName,DC.O_RDWR,0o644,identity);
        }
      } catch (err) {
        if (err.code === 'EEXIST') {
          return {
            ok: false,
            output: `Target ${realPath} appeared between approval and write — re-run as overwrite or pick a different path.`,
            error: 'STALE_CONTENT',
            meta: { lexicalPath: absPath, realPath, raceKind: 'create-eexist' },
          };
        }
        if (err.code === 'ELOOP') {
          return {
            ok: false,
            output: `Parent or leaf became a symlink between approval and write — kernel refused via O_NOFOLLOW.`,
            error: 'COMMIT_FAILED',
            meta: { lexicalPath: absPath, realPath, raceKind: 'symlink-eloop' },
          };
        }
        if (err.code === 'EISDIR') {
          return {
            ok: false,
            output: `Refusing to overwrite directory ${realPath} with file content.`,
            error: 'TARGET_IS_DIR',
          };
        }
        if (err.code === 'ENOENT') {
          return {
            ok: false,
            output: `Target ${realPath} disappeared between approval and write.`,
            error: 'COMMIT_FAILED',
            meta: { lexicalPath: absPath, realPath, raceKind: 'enoent' },
          };
        }
        if (err.code === 'ENOTDIR') {
          return {
            ok: false,
            output: `Parent ${parentDir} stopped being a directory between approval and write.`,
            error: 'COMMIT_FAILED',
            meta: { lexicalPath: absPath, realPath, raceKind: 'parent-swap' },
          };
        }
        return { ok: false, output: `Open error: ${err.message}`,
          error: err.code === 'FILE_SAFETY_DENIED' ? 'COMMIT_FAILED' : err.message,
          meta: { raceKind: err.raceKind } };
      }

      try {
        if (openLeaf && (openLeaf.parentDev !== parentDevAtPrecheck ||
            openLeaf.parentIno !== parentInoAtPrecheck ||
            openLeaf.leafStat.ino !== preReadInoIdent.ino ||
            openLeaf.leafStat.dev !== preReadInoIdent.dev)) {
          return {ok:false,error:'COMMIT_FAILED',output:'Target or parent replaced before write.',
            meta:{lexicalPath:absPath,realPath,raceKind:'inode-mismatch'}};
        }
        const currentBuffer = openLeaf ? readFromStartFd(openLeaf.leafFd) : Buffer.alloc(0);
        if (!currentBuffer.equals(oldBuffer)) {
          return {ok:false,error:'STALE_CONTENT',output:'File changed before write. Review the latest content.',
            meta:{lexicalPath:absPath,realPath}};
        }
        committed.assertActive();
        // ── 9. Snapshot from buffer we already have ──────────────────────
        const snap = await snapshotBeforeWrite(realPath, {
          chatId,
          requestedBy: 'file_write',
          reason: isCreate ? 'create' : 'overwrite',
          lexicalPath: absPath,
          preReadContent: isCreate ? null : oldBuffer,
        });

        try {
          publishApprovedFile(identity,Buffer.from(content,'utf8'),committed.assertActive);
        } catch (error) {
          return filePublicationFailure(error,{workspacePath,lexicalPath:absPath,realPath,backupOperationId:snap.operationId});
        }

        // ── 11. Record diff for restore-with-context ─────────────────────
        if (!isCreate && diffPreview) {
          try { await recordAfterDiff(snap.operationId, diffPreview); } catch {}
        }

        const lineCount = content.split('\n').length;
        return {
          ok: true,
          output: `Written ${realPath} — ${lineCount} line(s), ${content.length} bytes.`,
          meta: {
            path: realPath,
            lexicalPath: absPath,
            lines: lineCount,
            bytes: content.length,
            backupOperationId: snap.operationId,
            wasCreate: isCreate,
            change: { kind: isCreate ? 'created' : 'overwrite', path: realPath, before: currentBuffer.toString('utf8').slice(0, 8000), after: content.slice(0, 8000), truncated: currentBuffer.length > 8000 || content.length > 8000 },
          },
        };
      } catch (err) {
        return {
          ok: false,
          output: `Write error: ${err.message}`,
          error: err.message,
        };
      } finally {
        openLeaf?.closeLeaf();
      }
    } catch (error) {
      return { ok: false, error: 'COMMIT_FAILED', output: error.message };
    } finally { identityOwner.close(); }
  },
};
