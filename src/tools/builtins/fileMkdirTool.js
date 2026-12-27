import { FileIdentityOwner } from '../../safety/dirfdOps.js';
import {missingWorkspaceResult} from '../workspace.js';
/**
 * Built-in tool: file_mkdir
 *
 * Round 13 (2026-05-03): use `mkdirat` syscall through a parent
 * dirfd. The parent dir is opened as O_DIRECTORY|O_NOFOLLOW (catches
 * symlinked-parent attack) then mkdirat creates the leaf relative to
 * the dirfd's inode — atomic with the dir-binding, no parent-swap
 * race window.
 *
 * Single-level only: to make /a/b/c, the agent must call file_mkdir
 * for /a, then /a/b, then /a/b/c. Each level is a separate
 * user-approved op (bypassGrants: true on the gate prompt).
 */

import { isAbsolute, resolve } from 'node:path';

import {
  requestWrite,
  commitOperation,
  precheckHardBlockedWrite,
  OP_KIND,
} from '../../safety/fileSafetyGate.js';
import {
  openParentDirFd,
  splitParentLeaf,
  _raw,
} from '../../safety/dirfdOps.js';
import { closeSync as closeFdSync, fstatSync } from 'node:fs';

export const fileMkdirTool = {
  id: 'file_mkdir',
  name: 'File Mkdir',
  description:
    'Create a single new directory at the given path. ' +
    'The parent directory must already exist as a regular directory; ' +
    'this tool does NOT recursively create intermediate parents — to ' +
    'make /a/b/c call file_mkdir three times. ' +
    'Sensitive paths (system, credential, $MELO_HOME) are hard-rejected. ' +
    'The user sees a confirmation dialog before any disk write.',
  category: 'filesystem',
  requiresPermission: true,
  permissionGate: 'file-safety', // One operation-specific prompt; executor still enforces explicit deny rules.
  observesOwnLifecycle: true, // Nothing has run until the card is answered.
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
        description: 'Absolute or workspace-relative path of the directory to create.',
      },
    },
    required: ['path'],
  },
  examples: [
    { path: 'src/utils' },
  ],

  async run(args, context = {}) {
    const identityOwner = new FileIdentityOwner();
    try {
      const { path: dirPath } = args;
      const { workspacePath, sseEmitter, signal, chatId } = context;

      if (typeof dirPath !== 'string' || !dirPath) {
        return { ok: false, output: 'path must be a non-empty string.', error: 'INVALID_PATH' };
      }

      const missingWorkspace = missingWorkspaceResult(workspacePath);
      if (missingWorkspace) return missingWorkspace;

      const absPath = isAbsolute(dirPath)
        ? dirPath
        : resolve(workspacePath, dirPath);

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

      if (precheck.exists) {
        return {
          ok: false,
          output: `${absPath} already exists; file_mkdir refuses to create over an existing entry.`,
          error: 'TARGET_EXISTS',
        };
      }

      const [parentDir, leafName] = splitParentLeaf(absPath);

      // ── 1b. Open parent dirfd (probe: must exist, real dir, not symlink) ──
      let parentFd = -1;
      let parentDevAtPrecheck;
      let parentInoAtPrecheck;
      try {
        parentFd = openParentDirFd(parentDir);
        const st = fstatSync(parentFd);
        parentDevAtPrecheck = st.dev;
        parentInoAtPrecheck = st.ino;
      } catch (err) {
        if (parentFd !== -1) { try { closeFdSync(parentFd); } catch {} }
        if (err.code === 'ENOENT') {
          return {
            ok: false,
            output: `Cannot create ${absPath}: parent directory ${parentDir} does not exist. Create the parent directory first.`,
            error: 'PARENT_NOT_FOUND',
          };
        }
        if (err.code === 'ELOOP') {
          return {
            ok: false,
            output: `Cannot create ${absPath}: parent ${parentDir} is a symlink.`,
            error: 'PARENT_NOT_DIR',
          };
        }
        if (err.code === 'ENOTDIR') {
          return {
            ok: false,
            output: `Cannot create ${absPath}: parent ${parentDir} is not a directory.`,
            error: 'PARENT_NOT_DIR',
          };
        }
        return {
          ok: false,
          output: `Cannot open parent ${parentDir}: ${err.message}`,
          error: err.message,
        };
      }
      let identity;
      try { identity = identityOwner.capture(absPath); }
      finally {
        try { closeFdSync(parentFd); } catch {}
        parentFd = -1;
      }

      // ── 2. UI approval ────────────────────────────────────────────────
      let approved;
      try {
        approved = await requestWrite({
          path: absPath,
          chatId,
          sseEmitter,
          signal,
          workspacePath,
          baseDir: workspacePath,
          isCreate: true,
          isDirectory: true,
          contentSize: 0,
          contentPreview: '(directory create — no content)',
          oldHash: null,
          newHash: null,
          diffPreview: null,
          bypassGrants: true,
        });
      } catch (err) {
        return {
          ok: false,
          output: err.message,
          error: err.code === 'FILE_SAFETY_DENIED' ? 'DENIED' : err.code === 'PERMISSION_NO_SURFACE' ? err.code : 'GATE_ERROR',
          meta: { executionStarted: false, denied: ['FILE_SAFETY_DENIED', 'PERMISSION_NO_SURFACE'].includes(err.code) },
        };
      }

      context.onExecutionState?.('running');
      // ── 3. Commit ─────────────────────────────────────────────────────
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
          error: 'COMMIT_FAILED',
        };
      }

      // ── 4. Reopen parent dirfd + cross-check + mkdirat ────────────────
      try {
        parentFd = openParentDirFd(parentDir);
      } catch (err) {
        if (err.code === 'ELOOP') {
          return {
            ok: false,
            output: `Parent ${parentDir} became a symlink between approval and mkdir.`,
            error: 'COMMIT_FAILED',
            meta: { lexicalPath: absPath, raceKind: 'parent-swap' },
          };
        }
        return {
          ok: false,
          output: `Cannot reopen parent ${parentDir}: ${err.message}`,
          error: err.message,
        };
      }

      try {
        const st = fstatSync(parentFd);
        if (st.dev !== parentDevAtPrecheck || st.ino !== parentInoAtPrecheck) {
          return {
            ok: false,
            output: `Parent ${parentDir} was replaced (inode/device changed) between approval and mkdir.`,
            error: 'COMMIT_FAILED',
            meta: { lexicalPath: absPath, raceKind: 'parent-swap' },
          };
        }

        try {
          identity.assertEntry(parentFd);
          committed.assertActive();
          _raw.mkdirat(parentFd, leafName, 0o755);
        } catch (err) {
          if (err.code === 'EEXIST') {
            return {
              ok: false,
              output: `Target ${absPath} appeared between approval and mkdir.`,
              error: 'STALE_CONTENT',
              meta: { lexicalPath: absPath, raceKind: 'create-eexist' },
            };
          }
          return { ok: false, output: `Mkdir error: ${err.message}`, error: err.message };
        }

        return {
          ok: true,
          output: `Created directory ${absPath}.`,
          meta: { path: absPath, lexicalPath: absPath },
        };
      } finally {
        try { closeFdSync(parentFd); } catch {}
      }
    } catch (error) {
      return { ok: false, error: 'COMMIT_FAILED', output: error.message };
    } finally { identityOwner.close(); }
  },
};
