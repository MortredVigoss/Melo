import { measureStage } from '../runtime/performanceTrace.js';
import {AsyncLocalStorage} from 'node:async_hooks';
import {realpath} from 'node:fs/promises';
import {resolve} from 'node:path';
const writers=new Map(), leases=new AsyncLocalStorage();

// ── Stuck-write handling (agent-loop-audit #3, 2026-10-16) ────────────────
// A cancelled member whose underlying tool ignores cancellation used to keep
// the workspace lease forever: every later writer for that workspace queued
// behind it with no abort race and no way out. The lease still protects
// against overlapping writes — that part was right — but now:
//   • a writer waiting for the lease is released by its own abort signal;
//   • after cancellation the drain of pending side effects is bounded; if
//     work is still running past the grace period the workspace is marked
//     BLOCKED instead of being silently held;
//   • later writers fail fast with WORKSPACE_BLOCKED (and a reason) rather
//     than hanging; the block clears itself the moment the stuck work settles,
//     or explicitly via clearWorkspaceBlock() from a recovery entry point.
export const DEFAULT_DRAIN_GRACE_MS=30_000;
const blocked=new Map(); // key → { since, pending, reason }

// AsyncLocalStorage can outlive the callback that held the lock. Check the
// live owner, including for a nested call returning to an outer workspace.
function activeLease(key) {
  for (let frame = leases.getStore(); frame; frame = frame.parent) {
    const {lease} = frame;
    if (lease.active && (key === undefined || lease.key === key)) return lease;
  }
  return null;
}

function checkBlock(key) {
  const block = blocked.get(key);
  if (block) throw Object.assign(new Error(`Workspace is blocked by an earlier write that has not finished since ${new Date(block.since).toISOString()} (${block.reason}). Wait for it to settle or restart Melo before writing here again.`), {code:'WORKSPACE_BLOCKED', since:block.since});
}

async function waitForTurn(previous, signal) {
  if (!signal) return previous;
  const cancelled = Promise.withResolvers();
  const stop = () => cancelled.reject(Object.assign(new Error('Member cancelled while waiting for workspace'), {code:'ABORTED'}));
  if (signal.aborted) stop();
  else signal.addEventListener('abort', stop, {once:true});
  try { await Promise.race([previous, cancelled.promise]); }
  finally { signal.removeEventListener('abort', stop); }
}

async function drainPending(lease) {
  // A settling operation can enqueue more work on the same lease.
  while (lease.pending.size) await Promise.allSettled([...lease.pending]);
}

async function finishLease(key, lease, signal, graceMs) {
  if (!lease.pending.size) return;
  const drained = drainPending(lease);
  if (!signal || !Number.isFinite(graceMs)) return drained;
  // Cancellation can arrive after a normal drain has already begun.
  const expired = Promise.withResolvers();
  let timer;
  const startGrace = () => { timer = setTimeout(expired.resolve, Math.max(0, graceMs), true); };
  if (signal.aborted) startGrace();
  else signal.addEventListener('abort', startGrace, {once:true});
  try {
    if (await Promise.race([drained, expired.promise])) {
      const pending = lease.pending.size;
      const block = {since:Date.now(), pending, reason:`${pending} cancelled write operation(s) still running`};
      blocked.set(key, block);
      drained.then(() => { if (blocked.get(key) === block) blocked.delete(key); });
    }
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', startGrace);
  }
}

// Keys are canonical (realpath) so /var vs /private/var on macOS resolve to
// the same lease; the inspectors below canonicalise the same way.
async function workspaceKey(workspacePath) {
 const path=resolve(workspacePath || '.');
 return realpath(path).catch(()=>path);
}

export async function workspaceBlockState(workspacePath) {
 return blocked.get(await workspaceKey(workspacePath)) || null;
}

export async function clearWorkspaceBlock(workspacePath) {
 return blocked.delete(await workspaceKey(workspacePath));
}

export async function withWorkspaceWriter(workspacePath,signal,work,{drainGraceMs=DEFAULT_DRAIN_GRACE_MS}={}) {
  const key = await workspaceKey(workspacePath);
  checkBlock(key);
  if (signal?.aborted) throw Object.assign(new Error('Member cancelled while waiting for workspace'), {code:'ABORTED'});
  const current = activeLease(key);
  // Re-entering A from B must charge pending work to A. Preserve the rest
  // of the stack so a subsequent return to B cannot wait on its own lock.
  if (current) return leases.run({lease:current, parent:leases.getStore()}, work);
  const previous = writers.get(key) || Promise.resolve();
  const done = Promise.withResolvers();
  const tail = previous.then(() => done.promise);
  writers.set(key, tail);
  // A cancelled waiter can return before its predecessor finishes. Keep that
  // dependency in the queue until the entire tail has actually settled.
  tail.then(() => { if (writers.get(key) === tail) writers.delete(key); });
  try {
    await measureStage('workspace.writer.wait', () => waitForTurn(previous, signal));
    if (signal?.aborted) throw Object.assign(new Error('Member cancelled while waiting for workspace'), {code:'ABORTED'});
    checkBlock(key);
    const lease = {key, active:true, pending:new Set()};
    try {
      return await leases.run({lease, parent:leases.getStore()}, async () => {
        try { return await work(); }
        finally { await finishLease(key, lease, signal, drainGraceMs); }
      });
    } finally { lease.active = false; }
  } finally { done.resolve(); }
}

// Cancellation can stop the tool caller before the actual side effect settles.
// Keep the workspace lease until that underlying work has drained.
export function trackWorkspaceWork(promise) {
 const lease=activeLease();if(!lease)return promise;
 lease.pending.add(promise);
 promise.then(()=>lease.pending.delete(promise),()=>lease.pending.delete(promise));
 return promise;
}
