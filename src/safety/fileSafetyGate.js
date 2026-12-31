import { FileIdentityOwner } from './dirfdOps.js';
import { commandTemplate, findCommandRule, saveCommandRule } from './commandRules.js';
import { recordPermission } from './permissionAudit.js';
import { permissionReceipt, rememberPermissionDecision } from './permissionReceipts.js';
/**
 * fileSafetyGate.js — unified entrypoint for every file operation in
 * the agent runtime.
 *
 * Every read / write / edit / move / delete from a builtin tool, MCP
 * server, or bash command MUST go through this gate. The gate decides
 * whether the operation is:
 *   - hard-blocked (sensitive path → immediate deny, no UI)
 *   - auto-allowed (workspace-internal read; per-chat grant in scope)
 *   - or requires interactive approval (UI dialog via SSE)
 *
 * The gate complements (does NOT replace) src/tools/permissions.js.
 * permissions.js gates by toolId ("can this tool run at all?").
 * fileSafetyGate gates by (operation, path) ("can this specific file
 * op happen?"). Both must pass for an op to proceed.
 *
 * Lifetime model:
 *   - In-flight prompts stored in process memory keyed by requestId
 *     (same pattern as src/tools/permissions.js).
 *   - Per-chat grants stored in chatScopedGrants.js — process memory
 *     only, never persisted.
 *   - Always allow persists exact-file grants after an explicit UI decision.
 *
 * SSE wire shape — every prompt fires:
 *   sseEmitter('tool_permission', {
 *     requestId, kind: 'file_safety', operation, ...payload
 *   })
 * The `kind: 'file_safety'` discriminator lets the existing
 * desktop-ui/app.js dispatcher route the dialog to the new layout
 * without disturbing the old toolId-only path.
 */

import { currentRequestContext, runWithRequestContext } from '../runtime/requestScope.js';
import { createRequestContext } from '../runtime/requestContext.js';
import { resolveRuntimePaths } from '../runtime/paths.js';
import { waitForAnswer } from '../runtime/userWait.js';
import { hasApprovalSurface, announcePromptClosed } from './permissionContext.js';
import { redactSecretsInText } from '../tools/secretRedaction.js';
import { randomUUID } from 'node:crypto';
import { stat, realpath } from 'node:fs/promises';
import { isAbsolute, normalize, resolve, sep, basename } from 'node:path';

import {
  isHardBlockedWrite,
  isHardBlockedDelete,
  readRequiresApproval,
  classifyPath,
  PATH_CATEGORY,
} from './sensitivePaths.js';
import {
  grantFile,
  grantDir,
  hasGrant,
  parentDir,
  GRANT_KIND,
} from './chatScopedGrants.js';
import { safeResolvePath } from './pathResolver.js';
import {
  findMatchingFileSafetyRule,
  addFileSafetyRule,
} from './fileSafetyAllowlist.js';

// Pick the more restrictive of two PATH_CATEGORY values. Used to
// decide sensitivity from BOTH the lexical input AND the realpath
// target — an attacker who creates `/etc/foo` as a symlink to
// `/tmp/bar` shouldn't get a benign classification just because the
// real target is /tmp; nor should a workspace symlink to ~/.ssh.
const _CAT_RANK = {
  [PATH_CATEGORY.SYSTEM]: 4,
  [PATH_CATEGORY.CREDENTIAL]: 3,
  [PATH_CATEGORY.MELO_INTERNAL]: 2,
  [PATH_CATEGORY.SAFE]: 1,
};
function moreRestrictiveCategory(a, b) {
  return (_CAT_RANK[a] || 0) >= (_CAT_RANK[b] || 0) ? a : b;
}
function isAnySensitive(lexicalPath, realPath, predicate) {
  return predicate(lexicalPath) || predicate(realPath);
}

export const OP_KIND = Object.freeze({
  READ: 'read',
  READ_BATCH: 'read_batch',
  WRITE_NEW: 'write_new',
  WRITE_OVERWRITE: 'write_overwrite',
  EDIT: 'edit',
  MOVE: 'move',
  DELETE: 'delete',
  BASH: 'bash',
  // One run of a command without the system sandbox (commandSandbox.js).
  BASH_OUTSIDE_SANDBOX: 'bash_outside_sandbox',
});

// Scope choices the UI can return from a prompt.
//   'once' — just this op
//   'file' — grant (chatId, exact path) for the rest of the chat
//   'dir'  — grant (chatId, parent dir) for the rest of the chat
//   'deny' — reject
export const SCOPE = Object.freeze({
  ONCE: 'once',
  FILE: 'file',
  DIR: 'dir',
  DENY: 'deny',
});

const REQUEST_TIMEOUT_MS = 120_000;

// Operation token TTL — how long after approval the caller has to
// commitOperation() before it expires and re-approval is required.
// 5 min is a generous window for normal tool execution while short
// enough that a long-idle approval doesn't sit around indefinitely.
const COMMIT_TTL_MS = 5 * 60 * 1000;

// requestId → pending entry
const _pending = new Map();

// Codex C round 2 (2026-05-03) — Q1C: gate now hands callers a
// `resolvedTarget` (the realPath at approval time) AND an opaque
// operationToken. Phase 2 tools normally just use resolvedTarget
// directly. For ops with a long approval-to-execution gap, the tool
// can pass the token back through commitOperation() to atomically
// re-verify that the lexical→real mapping has NOT been swapped
// since approval (defence against TOCTOU symlink swaps). On a
// mismatch commit throws and the tool MUST abort.
//
// Map: token → { kind, chatId, lexicalPath, expectedRealPath, issuedAt }
const _committedOps = new Map();

function denyError(message) {
  const err = new Error(message);
  err.code = 'FILE_SAFETY_DENIED';
  return err;
}

function toAbsolute(p, baseDir) {
  if (typeof p !== 'string' || !p) return '';
  if (isAbsolute(p)) return normalize(p);
  if (typeof baseDir === 'string' && isAbsolute(baseDir)) {
    return resolve(baseDir, p);
  }
  return resolve(p);
}

function isWithinWorkspace(absPath, workspacePath) {
  if (!workspacePath || typeof workspacePath !== 'string') return false;
  if (!isAbsolute(workspacePath)) return false;
  const ws = normalize(workspacePath);
  if (absPath === ws) return true;
  return absPath.startsWith(ws + sep);
}

// The card shows the whole text of what the user approves. Nothing on the way
// may shorten it without saying so on the card.
const textOf = value => typeof value === 'string' ? value : null;

// A task grant belongs to the captured run budget, role/project and real
// workspace identity. Weak ownership and run identity prevent reuse by the
// next message, another home, or a delegated Agent. Never persisted or synced.
const taskGrants = new WeakMap();
export function endTaskPermissions(context) { if (context?.budget) taskGrants.delete(context.budget); forgetTaskDenials(context); }

// A refusal is the opposite: it holds for the lead and every member of the run,
// whoever asked. They share one ledger of effects, while each has its own budget.
const taskDenials = new WeakMap();
const denialOwner = context => context?.turnEffects || context?.budget;
/** The run ended, or the user added new words to it and may now want what they refused before. */
export function forgetTaskDenials(context) { const owner = denialOwner(context); if (owner) taskDenials.delete(owner); }
function taskDenialKey(context, kind, payload) {
  const effect = ['write_new', 'write_overwrite', 'edit'].includes(kind) ? 'write' : kind;
  const target = typeof payload.command === 'string' ? [payload.command, payload.realCwd]
    : payload.realPath || payload.realPaths || [payload.srcRealPath, payload.dstRealPath, payload.dir, payload.fileCount, payload.sample];
  return JSON.stringify([context.home, context.runId, context.chatId, effect, target]);
}
function rememberTaskDenial({ context, kind, payload }) {
  const owner = denialOwner(context);
  if (!owner) return;
  if (!taskDenials.has(owner)) taskDenials.set(owner, new Set());
  taskDenials.get(owner).add(taskDenialKey(context, kind, payload));
}
function refusedInTask(context, kind, payload) {
  const denials = taskDenials.get(denialOwner(context));
  // A command that may not run at all may not run outside the sandbox either.
  return !!denials && [kind, ...(kind === OP_KIND.BASH_OUTSIDE_SANDBOX ? [OP_KIND.BASH] : [])].some(asked => denials.has(taskDenialKey(context, asked, payload)));
}
const REFUSED_IN_TASK = 'The user already refused this operation in this task, for every Agent that works on it. Continue independent permitted work without recreating this effect.';
function taskGrantScope(context, kind, payload, allowed) {
  const scope = context.permissionScope;
  if (!allowed || !context.runId || !context.budget || context.signal?.aborted || !scope?.workspace?.path || scope.workspace.unavailable || payload.sensitive || payload.hasSymlinkInChain || payload.hasSymlinks) return null;
  if (['write_new', 'write_overwrite', 'edit'].includes(kind) && payload.withinWorkspace === true) return { kind: 'workspace-write', workspace: scope.workspace.path };
  if (kind === 'bash' && payload.cwdInsideWorkspace === true && payload.commandTemplate) return { kind: 'command', workspace: scope.workspace.path, template: payload.commandTemplate };
  return null;
}
function taskGrantKey(context, descriptor) {
  return JSON.stringify([context.home, context.runId, context.chatId, context.permissionScope, descriptor]);
}
function hasTaskGrant(context, descriptor) {
  return !!descriptor && !context.signal?.aborted && taskGrants.get(context.budget)?.has(taskGrantKey(context, descriptor)) === true;
}
function addTaskGrant(context, descriptor) {
  if (!descriptor || context.signal?.aborted) return false;
  let grants = taskGrants.get(context.budget);
  if (!grants) { grants = new Set(); taskGrants.set(context.budget, grants); }
  grants.add(taskGrantKey(context, descriptor));
  return true;
}

// A run without the user (safety/unattended.js): the rule answers instead of a
// prompt. What it does not allow is kept for the user, never asked here.
async function unattendedDecision(context, kind, payload) {
  const target = payload.command || payload.realPath || payload.path || payload.dir || [payload.src, payload.dst].filter(Boolean).join(' → ') || (payload.paths || []).join(', ');
  if (payload.sensitive || !await context.unattended.permits(kind, payload)) {
    recordPermission({operation:kind,decision:'deny',reason:'无人在场，等待用户',path:payload.realPath || null},context);
    const shown = redactSecretsInText(String(target));
    throw denyError(context.unattended.wait(kind, shown.length > 300 ? shown.slice(0, 299) + '…' : shown));
  }
  recordPermission({operation:kind,decision:'allow',reason:'无人在场任务的范围内',path:payload.realPath || null},context);
  return { scope: SCOPE.ONCE, persistent: false };
}

// Send the prompt and wait for the UI's response. Returns the resolved
// scope choice ('once' | 'file' | 'dir'); rejects with FILE_SAFETY_DENIED
// on deny / timeout / abort.
function _prompt({ payload, sseEmitter, signal, chatId, kind, expectedConfirmation = null, persistentAllowed = true, taskAllowed = false }) {
  if (signal?.aborted) return Promise.reject(denyError('File operation aborted.'));
  const context = currentRequestContext() || createRequestContext({ chatId, signal });
  if (context.unattended) return unattendedDecision(context, kind, payload);
  // Same rule as tools/permissions.js (design audit T5 / F1): with no
  // approval surface the request can never be answered, so fail now instead
  // of holding the caller — and the whole polling loop behind it — for the
  // full timeout. `permissionSurface: 'headless'` opts back into waiting.
  if (!hasApprovalSurface(sseEmitter, context) && context?.permissionSurface !== 'headless') {
    const error = denyError(`File operation "${kind}" needs user approval, but this channel has no approval surface. Ask the user to run it from the Melo desktop app.`);
    error.code = 'PERMISSION_NO_SURFACE';
    return Promise.reject(error);
  }
  if (refusedInTask(context, kind, payload)) return Promise.reject(denyError(REFUSED_IN_TASK));
  const taskScope = taskGrantScope(context, kind, payload, taskAllowed);
  if (hasTaskGrant(context, taskScope)) {
    recordPermission({operation:kind,decision:'allow',reason:'用户本次任务范围授权',path:payload.realPath || taskScope.workspace},context);
    return Promise.resolve({ scope: SCOPE.ONCE, persistent: false, task: true });
  }
  const canPersist = persistentAllowed && !payload.sensitive && ((!!payload.realPath && ['read', 'write_new', 'write_overwrite', 'edit'].includes(kind)) || (kind === 'bash' && !!payload.commandTemplate));
  return new Promise((resolveFn, rejectFn) => {
    const requestId = randomUUID();

    const endWait = waitForAnswer(context, { requestId, ms: REQUEST_TIMEOUT_MS, expire: () => {
      signal?.removeEventListener('abort', onAbort);
      _pending.delete(requestId);
      announcePromptClosed(sseEmitter, requestId, 'timeout');
      rejectFn(denyError(`File safety prompt timed out after ${REQUEST_TIMEOUT_MS / 1000}s.`));
    } });

    const onAbort = () => {
      endWait();
      signal?.removeEventListener('abort', onAbort);
      _pending.delete(requestId);
      announcePromptClosed(sseEmitter, requestId, 'cancelled');
      rejectFn(denyError('File operation aborted.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    _pending.set(requestId, {
      chatId,
      kind,
      expectedConfirmation,
      context, payload, canPersist, taskScope,
      resolve: (decision) => {
        recordPermission({operation:kind,decision:'allow',reason:decision.task ? '用户本次任务范围授权' : decision.persistent ? '用户长期授权' : '用户单次授权',path:payload.realPath || null},context);
        endWait();
        signal?.removeEventListener('abort', onAbort);
        _pending.delete(requestId);
        resolveFn(decision);
      },
      reject: (reason) => {
        endWait();
        signal?.removeEventListener('abort', onAbort);
        _pending.delete(requestId);
        rejectFn(denyError(reason || 'Denied by user.'));
      },
      withdraw: () => { announcePromptClosed(sseEmitter, requestId, 'refused'); _pending.get(requestId)?.reject(REFUSED_IN_TASK); },
    });

    if (typeof sseEmitter === 'function') {
      try { sseEmitter('tool_permission', {
        requestId,
        kind: 'file_safety',
        operation: kind,
        ...payload,
        persistentAllowed: canPersist,
        taskScope,
      }); } catch (error) {
        _pending.get(requestId)?.reject(error.message || String(error));
      }
    }
  });
}

// ── UI response router ────────────────────────────────────────────────
//
// Wired through /api/tools/permission-response. The route validates,
// then calls resolveFileSafety(requestId, scope, extras).
//
// extras.confirmInput — for delete stage 2, the user-typed string. The
//   gate validates it against the expectedConfirmation captured at
//   prompt time, so the UI can't accidentally bypass the check.
// extras.persistent saves an exact-file rule before acknowledging approval.
export function resolveFileSafety(requestId, scope, extras = {}) {
  const entry = _pending.get(requestId);
  if (!entry) {
    return permissionReceipt(requestId) || { ok: false, reason: 'Unknown or expired file-safety request.' };
  }

  if (entry.context.home !== resolveRuntimePaths().home) return { ok: false, reason: 'Permission belongs to another home.' };
  if (entry.resolving) return { ok: false, reason: '授权正在保存，请稍候。' };
  if (scope === SCOPE.DENY) {
    rememberTaskDenial(entry);
    recordPermission({operation:entry.kind,decision:'deny',reason:'用户拒绝',path:entry.payload.realPath || null},entry.context);
    rememberPermissionDecision(requestId);
    entry.reject('User denied operation.');
    // The same question from another member of this run is answered as well.
    for (const other of [..._pending.values()]) if (!other.resolving && refusedInTask(other.context, other.kind, other.payload)) other.withdraw();
    return { ok: true };
  }

  if (entry.expectedConfirmation) {
    const typed = typeof extras.confirmInput === 'string' ? extras.confirmInput : '';
    if (typed !== entry.expectedConfirmation) {
      // Codex review (Phase 3 follow-up, 2026-05-04 🟡 P1): mismatch
      // used to entry.reject() outright, which deleted the pending
      // entry, made the operation fail in chat, and gave the user no
      // chance to correct a typo. Return a recoverable error instead
      // — entry stays in _pending until the request times out, and
      // the UI keeps the dialog open with an error banner so the user
      // can retry. Deny remains the explicit cancel path.
      return {
        ok: false,
        reason: 'CONFIRMATION_MISMATCH',
        expected: entry.expectedConfirmation,
      };
    }
  }

  if (scope === 'task') {
    if (extras.persistent || !entry.taskScope || !addTaskGrant(entry.context, entry.taskScope)) return { ok: false, reason: 'This request does not allow task-scoped authorization.' };
    rememberPermissionDecision(requestId);
    entry.resolve({ scope: SCOPE.ONCE, persistent: false, task: true });
    return { ok: true };
  }

  if (![SCOPE.ONCE, SCOPE.FILE, SCOPE.DIR].includes(scope)) {
    entry.reject(`Unknown scope "${scope}".`);
    return { ok: false, reason: `Unknown scope "${scope}".` };
  }

  if (extras.persistent) {
    if (!entry.canPersist || scope !== SCOPE.FILE) return { ok: false, reason: '此操作仅支持逐次确认；长期授权仅适用于当前文件。' };
    entry.resolving = true;
    return runWithRequestContext(entry.context, async () => {
      try {
        if (entry.kind === 'bash') await saveCommandRule(entry.payload.commandTemplate);
        else await addFileSafetyRule({ operation: entry.kind.startsWith('write_') ? 'write' : entry.kind, scope: 'file', realPath: entry.payload.realPath });
        if (!_pending.has(requestId)) return { ok: false, reason: '授权已过期，请重新发起操作。' };
        rememberPermissionDecision(requestId);
        entry.resolve({ scope, persistent: true });
        return { ok: true };
      } catch (error) {
        entry.resolving = false;
        return { ok: false, reason: `无法保存授权：${error.message}` };
      }
    });
  }
  rememberPermissionDecision(requestId);
  entry.resolve({ scope, persistent: false });
  return { ok: true };
}

// ── precheckHardBlockedWrite ─────────────────────────────────────────
//
// Codex D round 1 of Phase 2A (2026-05-03): Phase 2 tools used to
// stat() / readFile() / snapshotBeforeWrite() the target BEFORE
// asking the gate, so a write attempt against /etc/hosts or
// ~/.ssh/* would leak the file's contents into memory + into a
// .melo-backups/ entry before the gate had a chance to deny.
//
// This pre-check is the contract every write/edit/move/delete tool
// MUST run as its first fs-touching step. If it returns blocked:true,
// the tool surfaces a DENIED result without reading, stat'ing, or
// backing up anything. No UI dialog fires (sensitivity is
// deterministic from the path; nothing to ask the user about).
//
// Returns:
//   {
//     blocked: bool,                   // hard-rejected — caller returns DENIED
//     denyReason: string | null,       // human-readable reason for the rejection
//     realPath: string,                // resolved real path (for caller logging)
//     hasSymlinkInChain: bool,         // ditto, for diagnostics
//     category: string,                // most-restrictive PATH_CATEGORY
//   }
export async function precheckHardBlockedWrite(absPath) {
  const { realPath, hasSymlinkInChain, exists } = await safeResolvePath(absPath);
  if (isAnySensitive(absPath, realPath, isHardBlockedWrite)) {
    const category = moreRestrictiveCategory(
      classifyPath(absPath),
      classifyPath(realPath),
    );
    return {
      blocked: true,
      denyReason:
        `Refusing to operate on ${absPath} ` +
        (hasSymlinkInChain ? `(real target: ${realPath}) ` : '') +
        `— blocked by safety policy (category: ${category}).`,
      realPath,
      hasSymlinkInChain,
      exists,
      category,
    };
  }
  return {
    blocked: false,
    denyReason: null,
    realPath,
    hasSymlinkInChain,
    exists,
    category: moreRestrictiveCategory(
      classifyPath(absPath),
      classifyPath(realPath),
    ),
  };
}

export function listPendingFileSafetyRequests() {
  return Array.from(_pending.entries()).map(([id, entry]) => ({
    requestId: id,
    kind: entry.kind,
    chatId: entry.chatId,
  }));
}

// Test seam — wipes the in-flight map so a fresh suite isn't tripped
// by a leftover prompt or token from a prior assertion.
export function _clearPendingForTests() {
  for (const entry of _pending.values()) {
    try { entry.reject('Test cleanup.'); } catch {}
  }
  _pending.clear();
  for (const token of _committedOps.keys()) discardOperationToken(token);
}

// Issue an operation token after a successful approval. Phase 2
// tools may pass it to commitOperation() right before performing the
// fs op to atomically re-verify nothing was swapped underneath.
//
// `targets` is an array so a single op can bind multiple paths
// (Codex D round 3 — Q2A move-token: src AND dst must both verify;
// either being symlink-swapped after approval invalidates the move).
// Single-target callers pass a one-element array.
// Module-private — Codex C round 5 (2026-05-03) flagged the prior
// `export` as a hole: any production caller could mint a token and
// hand it to safeDeleteToTrash, bypassing requestDelete's two-stage
// approval. Tokens may now only be created via the public request*
// flow. backup.js + trash.js do their own no-UI atomic re-resolve
// via a small local helper instead of reaching into this module's
// internals.
function _issueOperationToken({ kind, chatId, targets, identities = [], signal }) {
  if (!Array.isArray(targets) || !targets.length) {
    throw new Error('_issueOperationToken requires a non-empty targets[] array.');
  }
  if (signal?.aborted) {
    for (const identity of identities) identity.close();
    throw denyError('Operation cancelled before issuing approval token.');
  }
  const token = randomUUID();
  _committedOps.set(token, {
    kind,
    chatId,
    targets: targets.map(t => ({
      lexical: t.lexical,
      expectedReal: t.expectedReal,
    })),
    identities,
    issuedAt: Date.now(),
  });
  // Auto-purge expired tokens. unref() keeps the timer from holding
  // the event loop open if the process tries to exit.
  const t = setTimeout(() => discardOperationToken(token), COMMIT_TTL_MS);
  const entry = _committedOps.get(token);
  entry.timer = t;
  entry.signal = signal;
  entry.capabilityCurrent = currentRequestContext()?.capabilityCurrent;
  entry.onAbort = () => discardOperationToken(token);
  signal?.addEventListener('abort', entry.onAbort, { once: true });
  if (typeof t.unref === 'function') t.unref();
  return token;
}

// Tokens own the approval handles until consumed or expired.
export function discardOperationToken(token) {
  const entry = _committedOps.get(token);
  if (!entry) return;
  _committedOps.delete(token);
  releaseOperationEntry(entry);
}

function releaseOperationEntry(entry) {
  clearTimeout(entry.timer);
  entry.signal?.removeEventListener('abort', entry.onAbort);
  for (const identity of entry.identities) identity.close();
}

// Re-verify the lexical→real mapping captured at approval time.
// Returns { resolvedTarget, resolvedTargets, targets, kind, assertActive } on
// success; throws on expired, unknown, kind-mismatched, or
// symlink-swapped operations.
//
// `resolvedTarget` is shorthand for `resolvedTargets[0]` so single-
// target callers don't have to unpack the array. Multi-target callers
// (move with both src + dst, restore* with originalPath) read the
// full array. ANY single target mismatch fails the entire commit —
// partial commits are not allowed.
//
// Codex D round 6 (2026-05-03): the optional `opts.expectedKind`
// (single OP_KIND value) or `opts.expectedKinds` (array of OP_KIND
// values) lets the consumer enforce that the token was issued for
// the operation it's about to perform. A delete entrypoint MUST
// pass expectedKind: OP_KIND.DELETE so a write/edit/move token
// can never be replayed as a delete (and vice-versa). Tokens are
// still single-use; the kind check happens BEFORE the lexical→real
// re-verify so a kind-mismatch consumes the token without leaving
// it valid for a different consumer to misuse later.
//
// Phase 2 contract: tools that perform their fs op more than a few
// hundred ms after approval, or that read external state in between,
// MUST call this right before the actual write/edit/move/delete and
// use the returned resolvedTarget(s) for the fs call (NOT the
// caller's original input). Tools that execute synchronously may use
// the resolvedTarget from the request* return value directly — the
// TOCTOU window is then bounded by node's microtask queue.
export async function commitOperation(token, opts = {}) {
  const entry = _committedOps.get(token);
  if (!entry) {
    throw denyError('Operation token unknown or already consumed.');
  }
  // Claim before the first await: concurrent consumers cannot share a token.
  _committedOps.delete(token);
  clearTimeout(entry.timer);
  entry.signal?.removeEventListener('abort', entry.onAbort);
  try {
    if (Date.now() - entry.issuedAt > COMMIT_TTL_MS) {
      throw denyError('Operation token expired; re-approval required.');
    }
    // Kind enforcement (Codex D round 6). Done BEFORE re-resolve so a
    // mismatched token is consumed without giving a future caller a
    // window to misuse it.
    const expected = Array.isArray(opts.expectedKinds)
      ? opts.expectedKinds
      : opts.expectedKind != null
        ? [opts.expectedKind]
        : null;
    if (expected && !expected.includes(entry.kind)) {
      throw denyError(
        `Operation kind mismatch: token is for "${entry.kind}", ` +
        `consumer expected one of [${expected.join(', ')}]. ` +
        `A token issued for one operation cannot be replayed as another.`,
      );
    }
    const resolved = [];
    const targetPairs = [];
    for (const target of entry.targets) {
      const fresh = await safeResolvePath(target.lexical);
      if (fresh.realPath !== target.expectedReal) {
          throw denyError(
          `Path mapping changed between approval and execution: ` +
          `lexical=${target.lexical} approvedReal=${target.expectedReal} nowReal=${fresh.realPath}`,
        );
      }
      resolved.push(fresh.realPath);
      targetPairs.push({ lexical: target.lexical, resolvedReal: fresh.realPath });
    }
    // The approval token is consumed here, while revocation remains live
    // through asynchronous preparation. Use only the original authorization.
    const signal = entry.signal;
    const assertActive = () => {
      if (signal?.aborted || (entry.capabilityCurrent && !entry.capabilityCurrent()))
        throw denyError('Operation cancelled before commit.');
    };
    assertActive();
    for (const identity of entry.identities) identity.assertCurrent();
    // Transfer ownership before finally disposes the single-use token.
    if (opts.identityOwner) {
      for (const identity of entry.identities) opts.identityOwner.add(identity);
      entry.identities = [];
    }
    return {
      assertActive,
      resolvedTarget: resolved[0],
      resolvedTargets: resolved,
      // Codex C round 4 (2026-05-03): expose the lexical→real pair so
      // downstream consumers (safeDeleteToTrash) can run defence-in-depth
      // hard-block checks against BOTH ends, not just the resolved
      // target the gate originally vetted.
      targets: targetPairs,
      kind: entry.kind,
    };
  } finally { releaseOperationEntry(entry); }
}

// ── Per-operation entrypoints ─────────────────────────────────────────

// Single-file read.
//   - sensitive (~/.ssh, /etc, …) → always interactive, never auto-allowed
//   - workspace-internal AND no symlink chain → silent allow
//   - per-chat grant covers the realPath → silent allow
//   - otherwise → interactive prompt
//
// Codex C round 1 (2026-05-03) safety contract:
//   • sensitivity is decided on BOTH lexical AND realpath (most
//     restrictive wins); a workspace symlink to ~/.ssh classifies as
//     CREDENTIAL even though the lexical path is benign
//   • workspace silent-allow requires lexical AND real both inside
//     workspace (Q1A). A workspace symlink pointing OUTSIDE workspace
//     forces a prompt
//   • grants are keyed on realPath, not lexical, so re-pointing a
//     symlink invalidates the grant
export async function requestRead({
  path,
  chatId,
  sseEmitter,
  signal,
  workspacePath,
  baseDir,
  bypassGrants = false,
}) {
  const realWorkspace = typeof workspacePath === 'string' && isAbsolute(workspacePath)
    ? await realpath(workspacePath).catch(() => null) : null;
  const abs = toAbsolute(path, baseDir);
  if (!abs) throw denyError('Read requested with empty path.');

  const { realPath, hasSymlinkInChain, exists } = await safeResolvePath(abs);

  // Sensitivity: most restrictive of lexical + real.
  const sensitive = isAnySensitive(abs, realPath, readRequiresApproval);
  const category = moreRestrictiveCategory(
    classifyPath(abs),
    classifyPath(realPath),
  );

  if (!sensitive) {
    const lexicalInWs = isWithinWorkspace(abs, workspacePath);
    const realInWs = isWithinWorkspace(realPath, realWorkspace);
    // Q1A: silent allow only when BOTH lexical and real sit inside
    // workspace. A workspace symlink to /tmp/foo (real outside ws)
    // forces a prompt.
    if (lexicalInWs && realInWs) {
      return { resolvedTarget: realPath };
    }
    // Phase 2C follow-up #4 (Codex 🟠, 2026-05-04): bypassGrants
    // forces a fresh prompt AND skips recording a new grant after
    // the prompt. Used by knowledge.index for directory targets:
    // the default 'dir' scope grants parentDir(realPath), which
    // for an indexed dir would over-grant siblings (index of
    // /tmp/myproj → silent reads of /tmp/sibling/* in same chat).
    if (!bypassGrants && hasGrant(chatId, realPath, GRANT_KIND.READ)) {
      return { resolvedTarget: realPath };
    }
    // Phase 3b: persistent allowlist. Same suppression rules as the
    // per-chat grant — sensitive paths never silent-allow, bypassGrants
    // skips the lookup. The allowlist is keyed on realPath, so a
    // re-pointed symlink invalidates the rule.
    if (!bypassGrants) {
      const persistentRule = await findMatchingFileSafetyRule('read', realPath);
      if (persistentRule) {
        return { resolvedTarget: realPath };
      }
    }
  }

  let size = null;
  try {
    const s = await stat(realPath || abs);
    size = s.size;
  } catch {
    // Missing file — let the actual read raise the proper ENOENT.
  }

  const decision = await _prompt({
    sseEmitter, signal, chatId,
    kind: OP_KIND.READ,
    persistentAllowed: !bypassGrants,
    payload: {
      path: abs,                      // what caller asked for
      realPath,                       // what'll actually be read
      hasSymlinkInChain,              // UI shows symlink warning
      exists,
      size,
      sensitive,
      category,
      workspacePath: workspacePath || null,
      withinWorkspace:
        isWithinWorkspace(abs, workspacePath) &&
        isWithinWorkspace(realPath, realWorkspace),
    },
  });

  // Sensitive paths: refuse to grant session-wide approval.
  if (sensitive) {
    return { resolvedTarget: realPath };
  }

  // Phase 2C follow-up #4: bypassGrants tells us NOT to record
  // any persistent grant from the user's scope choice. Useful for
  // tools that approve a directory target where the default
  // 'dir' scope (= grant parentDir) would over-grant.
  if (!bypassGrants) {
    if (!decision.persistent && decision.scope === SCOPE.FILE) {
      grantFile(chatId, realPath, [GRANT_KIND.READ]);
    } else if (!decision.persistent && decision.scope === SCOPE.DIR) {
      grantDir(chatId, parentDir(realPath), [GRANT_KIND.READ]);
    }
    // Phase 3b: persistent="yes" attaches a forever rule on top of
    // (not in place of) the per-chat grant. SCOPE.FILE → exact-path
    // rule, SCOPE.DIR → parent-dir prefix rule. Sensitive paths fall
    // through `if (sensitive)` above and never reach here.
 else if (decision.persistent && decision.scope === SCOPE.DIR) {
      try { await addFileSafetyRule({ operation: 'read', scope: 'dir', realPath: parentDir(realPath) }); }
      catch { /* see above */ }
    }
  }
  return { resolvedTarget: realPath };
}

// Batch read (glob, grep, knowledge index, PDF page sweep, …).
//
// Codex C round 1 (2026-05-03) flagged the previous "trust the
// caller's summary" contract as unsafe — a glob hit list could
// quietly include `~/.ssh/id_rsa` and get a single coarse approval.
//
// New contract: caller MUST pass `paths: [absPath...]`. The gate
// resolves each one, partitions into sensitive vs. benign by
// realpath, and:
//   • benign batch → one summary prompt covering all benign paths
//   • each sensitive path → its own single-file prompt via the
//     normal requestRead() path (with sensitive=true)
//
// `summary` is still accepted as an optional caller-provided overlay
// (so tools can offer human-friendly counts / extensions / byte
// totals), but the authoritative paths array is what the gate
// audits.
export async function requestReadBatch({
  paths,
  summary,
  chatId,
  sseEmitter,
  signal,
  workspacePath,
  baseDir,
}) {
  const realWorkspace = typeof workspacePath === 'string' && isAbsolute(workspacePath)
    ? await realpath(workspacePath).catch(() => null) : null;
  if (!Array.isArray(paths) || !paths.length) {
    throw denyError('requestReadBatch requires a non-empty paths[] array.');
  }

  // Resolve every path safely. We collect both lexical + real so the
  // UI can show the user what's actually being touched.
  const resolved = [];
  for (const p of paths) {
    const abs = toAbsolute(p, baseDir);
    if (!abs) continue;
    const r = await safeResolvePath(abs);
    resolved.push({
      lexicalPath: abs,
      realPath: r.realPath,
      hasSymlinkInChain: r.hasSymlinkInChain,
      sensitive: isAnySensitive(abs, r.realPath, readRequiresApproval),
      category: moreRestrictiveCategory(
        classifyPath(abs),
        classifyPath(r.realPath),
      ),
    });
  }

  const sensitive = resolved.filter(r => r.sensitive);
  const benign = resolved.filter(r => !r.sensitive);

  // Sensitive paths: each goes through a single-file approval. We
  // sequentially invoke requestRead so the user sees N modal prompts
  // (one per sensitive hit) — never bundled into one coarse decision.
  for (const entry of sensitive) {
    await requestRead({
      path: entry.lexicalPath,
      chatId,
      sseEmitter,
      signal,
      workspacePath,
    });
  }

  // Benign batch (or zero, if all hits were sensitive and approved):
  // one summary prompt. Skip if the partition leaves nothing benign.
  if (benign.length === 0) return;

  await _prompt({
    sseEmitter, signal, chatId,
    kind: OP_KIND.READ_BATCH,
    payload: {
      dir: summary?.dir || null,
      fileCount: benign.length,
      extensions: Array.isArray(summary?.extensions)
        ? summary.extensions.slice(0, 32)
        : [],
      byteRange: summary?.byteRange || null,
      sample: benign.slice(0, 12).map(b => ({
        lexicalPath: b.lexicalPath,
        realPath: b.realPath,
        hasSymlinkInChain: b.hasSymlinkInChain,
      })),
      sensitiveCount: sensitive.length,
      hasSymlinks: benign.some(b => b.hasSymlinkInChain),
      workspacePath: workspacePath || null,
      withinWorkspace: benign.every(b =>
        isWithinWorkspace(b.lexicalPath, workspacePath) &&
        isWithinWorkspace(b.realPath, realWorkspace),
      ),
    },
  });
  // Batch reads do not produce per-file or per-dir grants — too coarse
  // to be safe. "Allow once" only.
}

// Write — both new-file create and overwrite. The caller passes hashes
// + a diff preview when overwriting so the user can see what's about
// to change.
//
// Codex C round 1 (2026-05-03): hard-block check now uses the most
// restrictive of (lexical, real). A workspace symlink to /etc/hosts
// would write through to /etc/hosts at the kernel — must hard-reject
// even though the lexical path is benign. Q2B: when a symlink exists
// anywhere in the chain, the prompt payload sets `hasSymlinkInChain`
// + reveals `realPath` so the UI can display "WARNING: target is a
// symlink to X".
export async function requestWrite({
  path,
  chatId,
  sseEmitter,
  signal,
  workspacePath,
  baseDir,
  isCreate = false,
  isDirectory = false,
  contentSize = null,
  contentPreview = null,
  oldHash = null,
  newHash = null,
  diffPreview = null,
  // Characters of the replaced text that the preview leaves out.
  diffHidden = 0,
  bypassGrants = false,
}) {
  // Without the user only the task's own folder counts, not what other conversations were allowed.
  if (currentRequestContext()?.unattended) bypassGrants = true;
  const identityOwner = new FileIdentityOwner();
  try {
    const realWorkspace = typeof workspacePath === 'string' && isAbsolute(workspacePath)
      ? await realpath(workspacePath).catch(() => null) : null;
    const abs = toAbsolute(path, baseDir);
    if (!abs) throw denyError('Write requested with empty path.');

    const { realPath, hasSymlinkInChain } = await safeResolvePath(abs);

    if (isAnySensitive(abs, realPath, isHardBlockedWrite)) {
      const cat = moreRestrictiveCategory(classifyPath(abs), classifyPath(realPath));
      throw denyError(
        `Write to ${abs} is blocked by safety policy (category: ${cat}` +
        (hasSymlinkInChain ? `, real target: ${realPath}` : '') + ').',
      );
    }

    identityOwner.capture(realPath);

    // Grants are keyed on realPath so re-pointing a symlink invalidates
    // prior approvals (defence against TOCTOU within a long chat).
    // Codex Phase 2A round 10 (2026-05-03): callers that must always
    // prompt (file_mkdir's "every dir level approved separately"
    // contract) pass bypassGrants:true.
    if (!bypassGrants && hasGrant(chatId, realPath, GRANT_KIND.WRITE)) {
      const operationToken = _issueOperationToken({
        signal,
        identities: identityOwner.takeAll(),
        kind: OP_KIND.WRITE_OVERWRITE,
        chatId,
        targets: [{ lexical: abs, expectedReal: realPath }],
        });
      return { resolvedTarget: realPath, operationToken };
    }
    // Phase 3b: persistent allowlist hit also bypasses the prompt, with
    // the same bypassGrants suppression and the same realPath-keyed
    // invalidation guarantee.
    if (!bypassGrants) {
      const persistentRule = await findMatchingFileSafetyRule('write', realPath);
      if (persistentRule) {
        const operationToken = _issueOperationToken({
        signal,
        identities: identityOwner.takeAll(),
          kind: OP_KIND.WRITE_OVERWRITE,
          chatId,
          targets: [{ lexical: abs, expectedReal: realPath }],
        });
        return { resolvedTarget: realPath, operationToken };
      }
    }

    const decision = await _prompt({
      sseEmitter, signal, chatId,
      kind: isCreate ? OP_KIND.WRITE_NEW : OP_KIND.WRITE_OVERWRITE,
      taskAllowed: !bypassGrants,
      payload: {
        path: abs,
        realPath,
        hasSymlinkInChain,
        isCreate: !!isCreate,
        isDirectory: !!isDirectory,
        contentSize,
        contentPreview: textOf(contentPreview),
        oldHash,
        newHash,
        diffPreview: textOf(diffPreview),
        diffHidden,
        workspacePath: workspacePath || null,
        withinWorkspace:
          isWithinWorkspace(abs, workspacePath) &&
          isWithinWorkspace(realPath, realWorkspace),
      },
    });

    if (!decision.persistent && decision.scope === SCOPE.FILE) {
      grantFile(chatId, realPath, [GRANT_KIND.WRITE]);
    } else if (!decision.persistent && decision.scope === SCOPE.DIR) {
      grantDir(chatId, parentDir(realPath), [GRANT_KIND.WRITE]);
    }
    // Phase 3b: persistent flag stacks an exact-file rule on top of the
    // per-chat grant. We deliberately do NOT support a persistent dir
    // rule for write/edit — granting "agent may write anywhere under X
    // forever" is the exact blast-radius the gate exists to prevent.

    const operationToken = _issueOperationToken({
        signal,
        identities: identityOwner.takeAll(),
      kind: isCreate ? OP_KIND.WRITE_NEW : OP_KIND.WRITE_OVERWRITE,
      chatId,
      targets: [{ lexical: abs, expectedReal: realPath }],
      });
    return { resolvedTarget: realPath, operationToken };
  } finally { identityOwner.close(); }
}

// Edit — precise old/new substring replacement.
export async function requestEdit({
  path,
  chatId,
  sseEmitter,
  signal,
  workspacePath,
  baseDir,
  oldString = null,
  newString = null,
  diffPreview = null,
}) {
  const identityOwner = new FileIdentityOwner();
  try {
    const realWorkspace = typeof workspacePath === 'string' && isAbsolute(workspacePath)
      ? await realpath(workspacePath).catch(() => null) : null;
    const abs = toAbsolute(path, baseDir);
    if (!abs) throw denyError('Edit requested with empty path.');

    const { realPath, hasSymlinkInChain } = await safeResolvePath(abs);

    if (isAnySensitive(abs, realPath, isHardBlockedWrite)) {
      const cat = moreRestrictiveCategory(classifyPath(abs), classifyPath(realPath));
      throw denyError(
        `Edit of ${abs} is blocked by safety policy (category: ${cat}` +
        (hasSymlinkInChain ? `, real target: ${realPath}` : '') + ').',
      );
    }

    identityOwner.capture(realPath);

    const useGrants = !currentRequestContext()?.unattended;
    if (useGrants && (
      hasGrant(chatId, realPath, GRANT_KIND.EDIT) ||
      // A WRITE grant also covers EDIT — same blast radius, narrower op.
      hasGrant(chatId, realPath, GRANT_KIND.WRITE)
    )) {
      const operationToken = _issueOperationToken({
        signal,
        identities: identityOwner.takeAll(),
        kind: OP_KIND.EDIT,
        chatId,
        targets: [{ lexical: abs, expectedReal: realPath }],
        });
      return { resolvedTarget: realPath, operationToken };
    }
    // Phase 3b: persistent allowlist. findMatchingFileSafetyRule treats
    // a 'write' rule as covering 'edit' (same write-grant-covers-edit
    // semantics as chatScopedGrants).
    if (useGrants) {
      const persistentRule = await findMatchingFileSafetyRule('edit', realPath);
      if (persistentRule) {
        const operationToken = _issueOperationToken({
        signal,
        identities: identityOwner.takeAll(),
          kind: OP_KIND.EDIT,
          chatId,
          targets: [{ lexical: abs, expectedReal: realPath }],
        });
        return { resolvedTarget: realPath, operationToken };
      }
    }

    const decision = await _prompt({
      sseEmitter, signal, chatId,
      kind: OP_KIND.EDIT,
      taskAllowed: true,
      payload: {
        path: abs,
        realPath,
        hasSymlinkInChain,
        oldExcerpt: textOf(oldString),
        newExcerpt: textOf(newString),
        diffPreview: textOf(diffPreview),
        workspacePath: workspacePath || null,
        withinWorkspace:
          isWithinWorkspace(abs, workspacePath) &&
          isWithinWorkspace(realPath, realWorkspace),
      },
    });

    if (!decision.persistent && decision.scope === SCOPE.FILE) {
      grantFile(chatId, realPath, [GRANT_KIND.EDIT, GRANT_KIND.WRITE]);
    } else if (!decision.persistent && decision.scope === SCOPE.DIR) {
      grantDir(chatId, parentDir(realPath), [GRANT_KIND.EDIT, GRANT_KIND.WRITE]);
    }
    // Phase 3b: persistent rule for edit is stored under operation:'edit'
    // (write-rules already cover edit at lookup time). Same no-dir-persistent
    // policy as the write path.

    const operationToken = _issueOperationToken({
        signal,
        identities: identityOwner.takeAll(),
      kind: OP_KIND.EDIT,
      chatId,
      targets: [{ lexical: abs, expectedReal: realPath }],
      });
    return { resolvedTarget: realPath, operationToken };
  } finally { identityOwner.close(); }
}

// Move / rename. Always interactive; no session grants — every move is
// re-prompted because src and dst combine to too many surprising shapes
// to safely batch under one approval.
export async function requestMove({
  src,
  dst,
  chatId,
  sseEmitter,
  signal,
  workspacePath,
  baseDir,
}) {
  const identityOwner = new FileIdentityOwner();
  try {
    const realWorkspace = typeof workspacePath === 'string' && isAbsolute(workspacePath)
      ? await realpath(workspacePath).catch(() => null) : null;
    const absSrc = toAbsolute(src, baseDir);
    const absDst = toAbsolute(dst, baseDir);
    if (!absSrc || !absDst) throw denyError('Move requested with empty src or dst.');

    const srcResolved = await safeResolvePath(absSrc);
    const dstResolved = await safeResolvePath(absDst);

    if (isAnySensitive(absSrc, srcResolved.realPath, isHardBlockedWrite)) {
      const cat = moreRestrictiveCategory(
        classifyPath(absSrc),
        classifyPath(srcResolved.realPath),
      );
      throw denyError(
        `Move source ${absSrc} is blocked by safety policy (category: ${cat}).`,
      );
    }
    if (isAnySensitive(absDst, dstResolved.realPath, isHardBlockedWrite)) {
      const cat = moreRestrictiveCategory(
        classifyPath(absDst),
        classifyPath(dstResolved.realPath),
      );
      throw denyError(
        `Move destination ${absDst} is blocked by safety policy (category: ${cat}).`,
      );
    }

    // Pin lexical entries (move acts on links, not their targets).
    for (const abs of [absSrc, absDst]) {
      const parent = await realpath(parentDir(abs));
      identityOwner.capture(resolve(parent, basename(abs)));
    }

    await _prompt({
      sseEmitter, signal, chatId,
      kind: OP_KIND.MOVE,
      payload: {
        src: absSrc,
        dst: absDst,
        srcRealPath: srcResolved.realPath,
        dstRealPath: dstResolved.realPath,
        srcHasSymlinkInChain: srcResolved.hasSymlinkInChain,
        dstHasSymlinkInChain: dstResolved.hasSymlinkInChain,
        srcCategory: moreRestrictiveCategory(
          classifyPath(absSrc),
          classifyPath(srcResolved.realPath),
        ),
        dstCategory: moreRestrictiveCategory(
          classifyPath(absDst),
          classifyPath(dstResolved.realPath),
        ),
        workspacePath: workspacePath || null,
        withinWorkspace:
          isWithinWorkspace(absSrc, workspacePath) &&
          isWithinWorkspace(absDst, workspacePath) &&
          isWithinWorkspace(srcResolved.realPath, realWorkspace) &&
          isWithinWorkspace(dstResolved.realPath, realWorkspace),
      },
    });
    // No session grants for move — see header. Codex D round 3 (2026-05-03)
    // Q2A: token binds BOTH src and dst. commit-time re-resolves both;
    // if EITHER end gets symlink-swapped between approval and rename,
    // commitOperation throws. resolvedTargets[0] = src, [1] = dst.
    const operationToken = _issueOperationToken({
        signal,
      identities: identityOwner.takeAll(),
      kind: OP_KIND.MOVE,
      chatId,
      targets: [
        { lexical: absSrc, expectedReal: srcResolved.realPath },
        { lexical: absDst, expectedReal: dstResolved.realPath },
      ],
    });
    return {
      resolvedSrc: srcResolved.realPath,
      resolvedDst: dstResolved.realPath,
      operationToken,
    };
  } finally { identityOwner.close(); }
}

// Delete — two-stage. Stage 1 confirms intent. Stage 2 requires the
// user to type the filename (single delete) or the literal "DELETE"
// (multi delete). The gate validates the typed string itself, so the
// UI can never bypass the second check.
//
// IMPORTANT: this gate ONLY guards the prompt flow. The actual file
// removal MUST go through safeDeleteToTrash() in trash.js — never
// raw fs.unlink. fileDeleteTool.js (Phase 2) wires both halves.
export async function requestDelete({
  paths,
  chatId,
  sseEmitter,
  signal,
  workspacePath,
  baseDir,
  reason = null,
}) {
  const identityOwner = new FileIdentityOwner();
  try {
    const realWorkspace = typeof workspacePath === 'string' && isAbsolute(workspacePath)
      ? await realpath(workspacePath).catch(() => null) : null;
    const inputPaths = Array.isArray(paths) ? paths : [paths];
    const absPaths = [...new Set(inputPaths
      .map(p => toAbsolute(p, baseDir))
      .filter(Boolean))];
    if (!absPaths.length) throw denyError('Delete requested with no paths.');

    // Resolve every path. Hard-block check runs against BOTH lexical
    // and real (Codex C 2026-05-03 — symlink to /etc/hosts must reject).
    const resolved = [];
    for (const p of absPaths) {
      const r = await safeResolvePath(p);
      if (isAnySensitive(p, r.realPath, isHardBlockedDelete)) {
        const cat = moreRestrictiveCategory(
          classifyPath(p),
          classifyPath(r.realPath),
        );
        throw denyError(
          `Delete of ${p} is blocked by safety policy (category: ${cat}` +
          (r.hasSymlinkInChain ? `, real target: ${r.realPath}` : '') + ').',
        );
      }
      const parent = await realpath(parentDir(p));
      const identity = identityOwner.capture(resolve(parent, basename(p)));
      resolved.push({ identity, lexicalPath: p, realPath: r.realPath, hasSymlinkInChain: r.hasSymlinkInChain });
    }

    const expectedConfirmation =
      absPaths.length === 1 ? basename(absPaths[0]) : 'DELETE';

    // Both cards say whether everything to be deleted lies in the workspace.
    const withinWorkspace = resolved.every(r =>
      isWithinWorkspace(r.lexicalPath, workspacePath) &&
      isWithinWorkspace(r.realPath, realWorkspace),
    );

    // Stage 1 — intent.
    await _prompt({
      sseEmitter, signal, chatId,
      kind: OP_KIND.DELETE,
      payload: {
        stage: 'intent',
        paths: absPaths,
        realPaths: resolved.map(r => r.realPath),
        hasSymlinks: resolved.some(r => r.hasSymlinkInChain),
        reason,
        expectedConfirmation,
        withinWorkspace,
      },
    });

    // Stage 2 — string confirmation. Note expectedConfirmation is
    // captured into the entry so resolveFileSafety can validate.
    await _prompt({
      sseEmitter, signal, chatId,
      kind: OP_KIND.DELETE,
      expectedConfirmation,
      payload: {
        stage: 'confirm',
        paths: absPaths,
        realPaths: resolved.map(r => r.realPath),
        hasSymlinks: resolved.some(r => r.hasSymlinkInChain),
        expectedConfirmation,
        withinWorkspace,
      },
    });

    // Per-path commit tokens — Phase 2 fileDeleteTool uses these to
    // re-verify each target hasn't been symlink-swapped before
    // safeDeleteToTrash actually moves it to quarantine.
    const operationTokens = resolved.map((r, i) =>
      _issueOperationToken({
        signal,
        identities: [identityOwner.take(r.identity)],
        kind: OP_KIND.DELETE,
        chatId,
        targets: [{ lexical: absPaths[i], expectedReal: r.realPath }],
        }),
    );

    return {
      confirmedPaths: absPaths,
      confirmedRealPaths: resolved.map(r => r.realPath),
      operationTokens,
      expectedConfirmation,
    };
  } finally { identityOwner.close(); }
}

// Bash command containing risky file ops. The caller (bashTool, Phase
// 2) parses the command via bashRiskParser.js and passes a non-empty
// risks array if anything was flagged. Delete-class risks are refused
// outright with a message pointing the model at fileDeleteTool;
// overwrite/truncate-class risks are sent to the user for explicit
// approval.
//
// risks: [{ kind: 'delete'|'overwrite'|'truncate'|'in_place_edit'|'unknown',
//           pattern, target?, confidence }]
// sandbox: 'on' | 'off' | 'unavailable', shown on the card.
// outsideSandbox: { ran, paths } asks for one run without the sandbox. No saved
//   rule, task permission or unattended approval answers that question.
export async function requestBashOp({
  command,
  risks,
  chatId,
  sseEmitter,
  signal,
  workspacePath,
  effectiveCwd = null,
  cwdInsideWorkspace = null,
  realCwd = null,
  sandbox = null,
  outsideSandbox = null,
}) {
  if (!Array.isArray(risks) || !risks.length) return; // nothing risky

  for (const r of risks) {
    if (r && r.kind === 'delete') {
      throw denyError(
        `Bash command contains a destructive delete pattern (${r.pattern || r.kind}). ` +
        `Use the fileDelete tool instead so the file is moved to .melo-trash/ ` +
        `with two-step confirmation.`,
      );
    }
    // Phase 2D follow-up #7 (Codex 🔴, 2026-05-04): nested_shell wraps
    // arbitrary inner commands the parser cannot statically classify
    // (`bash -c '...'`, `eval '...'`, `xargs sh -c '...'`, `$(...)`,
    // `<(...)`, `>(...)`, backticks). A single user approval would let
    // the inner command include `rm -rf` and bypass the file_delete
    // trash + two-step confirmation pipeline. Reasoning recursively
    // about inner shell strings is itself an attack surface (quote
    // depth, glob/var expansion). Hard-reject the entire class — agent
    // must rewrite without nested shell, or use Phase 3 UI's
    // "always allow this exact command" once it lands.
    if (r && r.kind === 'nested_shell') {
      throw denyError(
        `Bash command uses a nested shell or shell substitution (${r.pattern || r.kind}). ` +
        `This is hard-rejected because the inner command cannot be safely classified — ` +
        `it could contain delete operations that would bypass the file_delete two-step ` +
        `confirmation. Rewrite the command without bash -c / eval / xargs sh -c / ` +
        `$(...) / <(...) / >(...) / backticks, or invoke the dedicated tool directly.`,
      );
    }
    // Phase 2D follow-up #13 (Codex 🔴, 2026-05-04): argv-rewriter
    // hard-reject. GNU `env -S` / `env --split-string` parses its
    // single string argument as a shebang-style argv list at exec
    // time, e.g. `env -S "bash -c 'rm x'"` actually runs
    // `bash -c 'rm x'`. The parser cannot classify the string
    // without re-running a full shell tokenizer; same risk profile
    // as nested_shell — refuse the entire pattern.
    if (r && r.kind === 'argv_rewrite') {
      throw denyError(
        `Bash command uses an argv-rewriting wrapper (${r.pattern || r.kind}). ` +
        `\`env -S\` / \`env --split-string\` re-tokenize their string argument ` +
        `into argv at exec time, hiding the actual program from static analysis. ` +
        `Rewrite the command without -S / --split-string and invoke the underlying ` +
        `program directly.`,
      );
    }
    // Phase 2D follow-up #10 (Codex 🔴, 2026-05-04): interpreter
    // inline-code execution (`python -c '...'`, `node -e '...'`,
    // `ruby -e '...'`, `perl -e '...'`, `php -r '...'`, heredoc-fed
    // `python <<EOF`, stdin-redirect `python < x.py`, pipe-fed
    // `cat x | python`). The carried code can call os.system /
    // os.unlink / fs.rm / equivalent, bypassing every file gate. As
    // with nested_shell, the user cannot reliably classify "is this
    // inline Python dangerous?" from a glance. Same hard-reject
    // contract — agent must write the code to a workspace file via
    // fileWrite (which IS gated) and then run `python script.py`
    // (no inline flag, allowed).
    if (r && r.kind === 'code_execution') {
      throw denyError(
        `Bash command runs inline code through a script interpreter (${r.pattern || r.kind}). ` +
        `This is hard-rejected because the carried code can perform any file / network / ` +
        `process operation, bypassing fileDelete / fileWrite / fileEdit gates. Write the ` +
        `code to a workspace file with fileWrite first (which IS gated), then invoke ` +
        `\`python script.py\` / \`node app.js\` etc. without -c / -e / heredoc / stdin pipe.`,
      );
    }
  }

  // Only a command approved for this very task runs without the user; saved command rules do not count.
  const context = currentRequestContext();
  if (outsideSandbox) {
    await _prompt({
      sseEmitter, signal, chatId,
      kind: OP_KIND.BASH_OUTSIDE_SANDBOX,
      persistentAllowed: false,
      payload: {
        command: command,
        risks: risks.slice(0, 32),
        workspacePath: workspacePath || null,
        effectiveCwd: effectiveCwd || null,
        realCwd: realCwd || null,
        cwdInsideWorkspace,
        alreadyRan: outsideSandbox.ran === true,
        refusedPaths: outsideSandbox.paths || [],
      },
    });
    return;
  }
  if (context?.unattended) {
    await unattendedDecision(context, OP_KIND.BASH, { command, realCwd });
    return;
  }

  const template = cwdInsideWorkspace ? await commandTemplate(command, realCwd || effectiveCwd) : null;
  if (await findCommandRule(template)) return;

  // Phase 2D follow-up #6 (Codex 🟠, 2026-05-04): payload now
  // includes the effective cwd info so the UI can show whether
  // a cwdOverride points outside the workspace. Without this the
  // user sees only `command` + `workspacePath` and can't tell if
  // the command is about to run in /etc / a sensitive dir.
  await _prompt({
    sseEmitter, signal, chatId,
    kind: OP_KIND.BASH,
    taskAllowed: true,
    payload: {
      command: command,
      commandTemplate: template,
      risks: risks.slice(0, 32),
      workspacePath: workspacePath || null,
      effectiveCwd: effectiveCwd || null,
      realCwd: realCwd || null,
      cwdInsideWorkspace: cwdInsideWorkspace,
      sandbox,
    },
  });
  // Bash approvals are always one-shot. Future commands re-prompt.
}
