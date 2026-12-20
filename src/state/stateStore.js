import {SOCIAL_READER_VERSION} from '../mcp/socialPresets.js';
import {migrateLegacyResults} from '../domain/artifact/artifactService.js';
import { serializeAgentState } from '../domain/agent/agentState.js';
import { backupAgentState } from './storageMigration.js';
import { measureStage, measureStageSync, startStage } from '../runtime/performanceTrace.js';
import { compactChatRuns } from '../persistence/turnArchive.js';
import { backupLegacyState } from './storageMigration.js';
import { createRequestContext } from '../runtime/requestContext.js';
import { currentRequestContext, runWithRequestContext } from '../runtime/requestScope.js';
import { realpathSync } from 'node:fs';
import { checkpointCacheGeneration, pruneThreadCheckpoints, verifyCommittedThreads } from '../memory/checkpointer.js';
import { syncDerivedSnapshot } from '../memory/derivedIndex.js';
import { dispatchDerivedCommit } from './derivedDispatcher.js';
// Serialized state transactions. Business services mutate the latest state; snapshots are read-only.
import { readFile, readdir, stat, lstat, mkdir, rm, link, rename } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { ownSnapshot, commitSnapshot, unchangedChats, metadataJson } from './ownedSnapshot.js';
import { dirname, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { atomicWriteJson } from '../storage.js';
import { getMeloHome } from '../config.js';
import { parseStatePayload } from './statePayload.js';
import {
  hydrateState,
  hydrateChatThreads,
  createDefaultState,
} from './stateHydration.js';
import { mergeDiskSkillsIntoState } from './diskSkills.js';
import {
  importAgentMarkdownFiles,
  queueAgentMarkdownPrime,
} from './markdownSync.js';
import { createAgentMarkdownFileHelpers } from '../persistence/agentMarkdownFiles.js';
import {
  persistChatThreads,
  serializeChatForPersistence,
} from './chatPersistence.js';
// Phase 7d-5δ commit 8b: ensureSelectedEntities moved to its own leaf
// (stateSelections.js) in commit 8a, which finally clears the §5 carve-out
// blocker that kept `updateStateAtomically` in desktopStore.js. The
// queue itself is module-private here (`stateWriteQueue`), so the
// natural home for `updateStateAtomically` is right alongside saveState.
import { ensureSelectedEntities } from './stateSelections.js';

// Per-home markdown-sync flag. CLAUDE.md §6 fix-5: the flag is keyed by an
// explicit `home` argument (not by `getMeloHome()` at access time) so the
// readStateSnapshot capture chain can pin every read+write to a single
// home value, even across awaits.
const markdownSyncedByHome = new Map();
function isMarkdownSyncedFor(home) {
  return markdownSyncedByHome.get(home) === true;
}
function markSyncedFor(home) {
  markdownSyncedByHome.set(home, true);
}

const stateQueues = new Map();
const committedByHome = new Map();
const loadingByHome = new Map();
const pendingProbes = new Map();
const MAX_RESIDENT_HOMES = 8;
const snapshotSource = Symbol('stateSnapshotSource');
const fingerprint = raw => createHash('sha256').update(raw).digest('hex');

// Build a home-bound load context. CLAUDE.md §6: every async hop inside
// readStateSnapshot uses the SAME captured home. The state.json path,
// the threads dir, the agents/ helper factory, the synced-flag key,
// and the prime scheduling all derive from this one capture — no later
// getMeloHome() reads, no lazy resolvers.
//
// fix-6 expansion: ctx now includes threadsDir + bound markdown helpers.
// Every state-machine helper that touches a home-derived path
// (hydrateChatThreads, persistChatThreads via the chain, the four
// checkpointer ops) accepts this ctx and uses its threadsDir.
function captureLoadContext(home = getMeloHome()) {
  home = resolve(home);
  try { home = realpathSync(home); } catch {}
  const stateFilePath = join(home, 'desktop', 'state.json');
  const threadsDir = join(home, 'desktop', 'threads');
  const storePath = join(home, 'desktop', 'store.sqlite');
  const { getAgentMarkdownPaths } = createAgentMarkdownFileHelpers({
    agentsDir: join(home, 'desktop', 'agents'),
  });
  return { home, stateFilePath, threadsDir, storePath, getAgentMarkdownPaths };
}

const previousManifest = ctx => join(dirname(ctx.stateFilePath), 'backups', 'previous-state.json');
const referenceDigest = chats => fingerprint(JSON.stringify(chats.map(c => [c.id, c.checkpointId])));
function invalidManifest() {
  return Object.assign(new Error('聊天清单缺失或损坏。已停止写入并保留历史文件，请核对数据目录并从有效备份恢复。'),
    { code: 'STATE_MANIFEST_INVALID' });
}

const checkpointSuffix = /--[a-f0-9]{64}$/;
const migrationPath = ctx => join(dirname(ctx.stateFilePath), 'backups', 'pending-checkpoints.json');

// A pre-index manifest has no way to distinguish orphan history from our
// own staged writes. Bind the exact prospective IDs to the old bytes BEFORE
// saving any checkpoint. Only files actually present and verified carry
// over to a second attempt. No staged transcript is hydrated as history.
async function requireCompatibleHistory(ctx, { legacyIds = new Set(), raw, original, initial = {} } = {}) {
  // A plan alone cannot distinguish an interrupted first write from lost
  // committed history. The first manifest must consume its unique staging
  // token before publication. A staged manifest left behind by interrupted
  // cleanup is never a token, even when its path matches the old plan.
  let source = raw === undefined ? null : fingerprint(raw);
  const stagePath = token => join(dirname(ctx.stateFilePath), 'first-' + token + '.pending');
  const pending = new Map();
  const staged = [];
  try {
    const plan = JSON.parse(await readFile(migrationPath(ctx), 'utf8'));
    if (raw === undefined && typeof plan?.source === 'string' &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(plan.source)) {
      const path = stagePath(plan.source);
      if ((await lstat(path)).isFile() &&
          await readFile(path, 'utf8') === JSON.stringify({ source: plan.source }, null, 2) + '\n') {
        initial.path = path;
        initial.source = source = plan.source;
      }
    }
    if (source && plan?.source === source && Array.isArray(plan.checkpoints)) {
      for (const id of plan.checkpoints) {
        if (typeof id !== 'string' || !checkpointSuffix.test(id) || !id.replace(checkpointSuffix, '').trim()) throw invalidManifest();
        pending.set(encodeURIComponent(id) + '.json', id);
      }
    }
  } catch (error) {
    if (error instanceof SyntaxError) throw invalidManifest();
    if (error.code !== 'ENOENT') throw error;
  }
  // An old reference authorizes only its exact checkpoint. A valid row
  // must never license deleting an unreferenced sibling on upgrade.
  const referenced = new Set((original?.chats || []).filter(row => row.checkpointId)
    .map(row => encodeURIComponent(row.checkpointId) + '.json'));
  // Legacy checkpoints used <chat-id>.json, never the compound digest
  // names. A plausible inline document must not authorize removing files
  // belonging to another generation, even if it has no version field.
  const allowed = new Set([...legacyIds].map(id => encodeURIComponent(id) + '.json'));
  let names;
  try { names = await readdir(ctx.threadsDir); }
  catch (error) { if (error.code !== 'ENOENT') throw error; names = []; }
  for (const name of names) {
    if (!name.endsWith('.json') || referenced.has(name)) continue;
    if (pending.has(name)) {
      const checkpointId = pending.get(name);
      staged.push({ id: checkpointId.replace(checkpointSuffix, ''), checkpointId });
      continue;
    }
    if (!allowed.has(name) || /--[a-f0-9]{64}\.json$/.test(name)) throw invalidManifest();
    const checkpoint = JSON.parse(await readFile(join(ctx.threadsDir, name), 'utf8'));
    if (!Array.isArray(checkpoint?.messages) || (checkpoint.threadId && encodeURIComponent(checkpoint.threadId) + '.json' !== name)) throw invalidManifest();
  }
  await verifyCommittedThreads(staged, ctx.threadsDir);
  try {
    // An interrupted first save may have copied this exact V3 manifest.
    // No other predecessor is compatible with an unindexed workspace.
    const backup = await readFile(previousManifest(ctx), 'utf8');
    if (original?._storageFormat !== 3 || backup !== JSON.stringify(original, null, 2) + '\n') throw invalidManifest();
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const plan = async ids => {
    const checkpoints = [...new Set([...staged.map(row => row.checkpointId), ...ids])];
    if (!checkpoints.length) return;
    if (!source) {
      source = randomUUID();
      initial.source = source;
      initial.path = stagePath(source);
      await atomicWriteJson(initial.path, { source });
    }
    await atomicWriteJson(migrationPath(ctx), { source, checkpoints });
  };
  // Only the verified temporary batch and known legacy sidecars are ours.
  plan.retired = [...staged.map(row => row.checkpointId), ...legacyIds];
  return plan;
}

async function validateManifest(parsed, ctx, raw) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalidManifest();
  const version = Object.hasOwn(parsed, '_storageFormat') ? parsed._storageFormat : 1;
  if (Object.hasOwn(parsed, '_revision') && (!Number.isSafeInteger(parsed._revision) || parsed._revision < 0)) throw invalidManifest();
  if (version > 3) throw Object.assign(new Error('This state was written by a newer Melo storage version.'), { code: 'STATE_VERSION_UNSUPPORTED' });
  if (![1, 2, 3].includes(version)) throw invalidManifest();
  if (!Array.isArray(parsed.chats)) {
    // Older, unrevisioned agent-only imports do not have a chat table.
    if (Object.hasOwn(parsed, 'chats') || parsed._revision != null || parsed._chatIndexHash != null) throw invalidManifest();
    return requireCompatibleHistory(ctx, { raw });
  }
  if (version < 2) {
    if (Object.hasOwn(parsed, '_chatIndexHash')) throw invalidManifest();
    const legacyIds = new Set();
    for (const chat of parsed.chats) {
      if (!chat || typeof chat !== 'object' || Array.isArray(chat) || chat.checkpointId != null ||
          (Object.hasOwn(chat, 'messages') && !Array.isArray(chat.messages))) throw invalidManifest();
      if (!Object.hasOwn(chat, 'id')) continue; // Some original inline imports generated IDs on load.
      if (typeof chat.id !== 'string' || !chat.id.trim() || legacyIds.has(chat.id)) throw invalidManifest();
      legacyIds.add(chat.id);
    }
    return requireCompatibleHistory(ctx, { legacyIds, raw });
  }
  const ids = new Set();
  for (const chat of parsed.chats) {
    if (!chat || typeof chat.id !== 'string' || !chat.id.trim() || ids.has(chat.id) ||
        !(chat.checkpointId === null || (typeof chat.checkpointId === 'string' &&
          chat.checkpointId.startsWith(chat.id + '--') && /^[a-f0-9]{64}$/.test(chat.checkpointId.slice(chat.id.length + 2))))) throw invalidManifest();
    ids.add(chat.id);
  }
  if (Object.hasOwn(parsed, '_chatIndexHash')) {
    if (parsed._chatIndexHash !== referenceDigest(parsed.chats)) throw invalidManifest();
  } else {
    return requireCompatibleHistory(ctx, { raw, original: parsed });
  }
}

function stateConflict() {
  return Object.assign(new Error('State changed during the transaction.'), { code: 'STATE_CONFLICT', statusCode: 409 });
}

async function optionalBytes(path) {
  try { return await readFile(path, 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function prepareCommit(ctx, source, chats, unchanged) {
  const raw = await optionalBytes(ctx.stateFilePath);
  const previous = await optionalBytes(previousManifest(ctx));
  if (raw === undefined) {
    if (source?.fingerprint) throw invalidManifest();
    const initial = {};
    const planMigration = await requireCompatibleHistory(ctx, { initial });
    return { initial, raw, previous, planMigration, retired: new Set(planMigration.retired) };
  }
  const version = fingerprint(raw);
  if (source?.fingerprint !== undefined && source.fingerprint !== version) throw stateConflict();
  const { parsed } = parseStatePayload(raw);
  const planMigration = await validateManifest(parsed, ctx, raw);
  const retired = new Set(planMigration?.retired);
  const plan = { raw, previous, planMigration, retired };
  if (!(Number(parsed._storageFormat) >= 2) || !Array.isArray(parsed.chats)) return plan;
  await verifyCommittedThreads(parsed.chats, ctx.threadsDir);
  for (const chat of parsed.chats) if (chat.checkpointId) retired.add(chat.checkpointId);

  // An interrupted indexed save may leave new immutable files. Only collect
  // the exact files recorded for this version, never a directory difference.
  if (!planMigration) {
    const pending = await optionalBytes(migrationPath(ctx));
    if (pending) {
      let record;
      try { record = JSON.parse(pending); } catch { /* unknown record: preserve */ }
      if (record?.source === version && Array.isArray(record.checkpoints)) {
        plan.interrupted = record.checkpoints.filter(id => typeof id === 'string' && checkpointSuffix.test(id));
        for (const id of plan.interrupted) retired.add(id);
      }
    }
  }
  if (parsed._storageFormat !== 3) return plan;
  const next = new Map(chats.map(chat => [chat.id, chat]));
  plan.cleared = new Set(parsed.chats.filter(c => !next.has(c.id) ||
    (c.checkpointId && !unchanged.has(c.id) && !next.get(c.id).messages.length)).map(c => c.id));
  plan.backup = plan.cleared.size ? null : parsed;
  if (previous !== undefined && previous !== raw) {
    let old;
    try { old = JSON.parse(previous); } catch { throw invalidManifest(); }
    // Matching chat IDs and adjacent revision numbers do not prove lineage.
    // The live manifest commits to the exact backup it intended to rotate.
    if (parsed._previousManifestHash === fingerprint(previous) && old?._storageFormat === 3 &&
        Array.isArray(old.chats) && old._chatIndexHash === referenceDigest(old.chats) &&
        old._revision + 1 === parsed._revision) {
      const active = new Set(parsed.chats.map(c => c.id));
      for (const chat of old.chats) if (active.has(chat.id) && chat.checkpointId) retired.add(chat.checkpointId);
    } else if (parsed._previousManifestHash !== fingerprint(previous)) {
      // Includes unbound legacy backups and an interrupted rotation. Preserve
      // the displaced bytes once and never use them to authorize collection.
      plan.displaced = true;
    }
  }
  return plan;
}

async function preservePredecessor(ctx, previous) {
  const source = previousManifest(ctx);
  const retained = join(dirname(source), 'preserved-' + fingerprint(previous) + '.json');
  if (!(await lstat(source)).isFile()) throw invalidManifest();
  try { await link(source, retained); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (!(await lstat(retained)).isFile() || await optionalBytes(retained) !== previous ||
      await optionalBytes(source) !== previous) throw stateConflict();
}

// A displaced manifest may share files with the live chat. Its references
// outlive the rotation that saved it, including future settings-only saves.
async function preservedCheckpoints(ctx) {
  const dir = dirname(previousManifest(ctx));
  let names;
  try { names = await readdir(dir); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const retained = new Set();
  for (const name of names) {
    if (!/^preserved-[0-9a-f]{64}\.json$/.test(name)) continue;
    const path = join(dir, name);
    if (!(await lstat(path)).isFile()) throw invalidManifest();
    const raw = await readFile(path, 'utf8');
    if (name !== 'preserved-' + fingerprint(raw) + '.json') throw invalidManifest();
    const backup = JSON.parse(raw);
    if (!Array.isArray(backup?.chats)) throw invalidManifest();
    for (const chat of backup.chats) if (chat?.checkpointId) retained.add(chat.checkpointId);
  }
  return [...retained];
}

// Never publish over a replacement that arrived while the staged files
// were written. Keep the migration token until the candidate is complete.
async function publishManifest(ctx, plan, next, write) {
  const stage = join(dirname(ctx.stateFilePath), 'manifest-' + randomUUID() + '.pending');
  try {
    await write(stage, next);
    if (await optionalBytes(previousManifest(ctx)) !== plan.previous ||
        await optionalBytes(ctx.stateFilePath) !== plan.raw) throw stateConflict();
    if (!plan.initial) return await rename(stage, ctx.stateFilePath);
    // First publication must also exclude a restore after the version check.
    const token = plan.initial.path;
    if (token) await rename(stage, token);
    try { await link(token || stage, ctx.stateFilePath); }
    catch (error) {
      if (error.code === 'EEXIST') throw stateConflict();
      // No commit took place. A retry still needs the unconsumed token.
      if (token && await optionalBytes(ctx.stateFilePath) === undefined)
        await atomicWriteJson(token, {source: plan.initial.source});
      throw error;
    }
    if (token) await rm(token, {force:true}).catch(() => {});
  } finally {
    await rm(stage, {force:true}).catch(() => {});
  }
}

async function readSnapshot({ persistRepair = false, maintenance = false, previousChats = [], home: requestedHome } = {}) {
  // Capture once at entry. Any later getMeloHome() reads inside this
  // function (or any function it awaits into) would be a §6 violation
  // and would re-introduce the cross-home leak Codex caught at fix-4.
  const ctx = captureLoadContext(requestedHome);
  const { home, stateFilePath, threadsDir, getAgentMarkdownPaths } = ctx;

  let manifestFound = false;
  try {
    const raw = await measureStage('state.manifest.read', () => readFile(stateFilePath, 'utf8'));
    manifestFound = true;
    const { parsed, repaired } = parseStatePayload(raw);
    await validateManifest(parsed, ctx, raw);
    const state = measureStageSync('state.normalize', () => hydrateState(parsed));
    const alreadySyncedThisHome = isMarkdownSyncedFor(home);
    const markdownImported = Number(parsed._storageFormat) >= 3 || alreadySyncedThisHome
      ? false
      : await importAgentMarkdownFiles(state, getAgentMarkdownPaths);
    if (!alreadySyncedThisHome) {
      if (maintenance) {
        markSyncedFor(home);
        await queueAgentMarkdownPrime(state, home, getAgentMarkdownPaths);
      }
    }
    const threadRepaired = await measureStage('state.threads.hydrate', () => hydrateChatThreads(state, { threadsDir, previousChats, deferHistory: true }));
    // Legacy manifests store messages in checkpoints. Classify generated
    // snippets only after their source replies have actually been hydrated.
    if(Array.isArray(parsed.artifacts))state.artifacts=migrateLegacyResults(parsed.artifacts,state.chats);
    const socialReadersMigrated = Number(parsed.settings?.socialReaderVersion || 0) < SOCIAL_READER_VERSION;
    const resultsMigrated=Array.isArray(parsed.artifacts)&&parsed.artifacts.some((a,i)=>a.kind!==state.artifacts[i]?.kind);
    await measureStage('state.skills.scan', () => mergeDiskSkillsIntoState(state));

    if ((repaired || markdownImported || threadRepaired || resultsMigrated || socialReadersMigrated) && persistRepair) {
      // Pass the entire captured ctx so the repair save also writes
      // state.json + thread checkpoints to the home we read from,
      // regardless of any env flip during this load chain.
      await persistStateAtomically(state, { ctx });
    }

    state[snapshotSource] ||= { home, fingerprint: fingerprint(raw), requiresRepair: repaired || markdownImported || threadRepaired || resultsMigrated || socialReadersMigrated, committedRuns: structuredClone(state.chatRuns || []) };
    return state;
  } catch (error) {
    if (!manifestFound && error && typeof error === 'object' && error.code === 'ENOENT') {
      await requireCompatibleHistory(ctx);
      const state = createDefaultState();
      state[snapshotSource] = { home, fingerprint: null };
      await importAgentMarkdownFiles(state, getAgentMarkdownPaths);
      if (maintenance) {
        markSyncedFor(home);
        await queueAgentMarkdownPrime(state, home, getAgentMarkdownPaths);
      }
      await measureStage('state.threads.hydrate', () => hydrateChatThreads(state, { threadsDir }));
      await mergeDiskSkillsIntoState(state);
      return state;
    }

    throw Object.assign(new Error(`Failed to read desktop state: ${error.message}`, { cause: error }), { code: error.code });
  }
}

async function manifestStamp(ctx) {
  try {
    const value = await stat(ctx.stateFilePath, { bigint: true });
    return `${value.dev}:${value.ino}:${value.size}:${value.mtimeNs}:${value.ctimeNs}`;
  } catch (error) { if (error.code === 'ENOENT') return 'missing'; throw error; }
}

function publishCommitted(ctx, state, stamp, unchanged = new Set(), { refreshed = false } = {}) {
  const previous = committedByHome.get(ctx.home)?.state;
  // Preserve read-time normalization of imported entities without traversing
  // every transcript during a commit.
  const normalized = { ...hydrateState({ ...state, chats: [] }), chats: state.chats };
  const committed = commitSnapshot(normalized, previous, unchanged);
  const entry = { state: committed, source: { ...state[snapshotSource], base: committed }, stamp,
    generation: checkpointCacheGeneration(ctx.threadsDir), loadedAt: refreshed ? Date.now() : (committedByHome.get(ctx.home)?.loadedAt || Date.now()) };
  committedByHome.delete(ctx.home);
  committedByHome.set(ctx.home, entry);
  while (committedByHome.size > MAX_RESIDENT_HOMES) committedByHome.delete(committedByHome.keys().next().value);
  return entry;
}

function ownCommitted(entry) {
  const snapshot = measureStageSync('state.snapshot.copy', () => ownSnapshot(entry.state));
  snapshot[snapshotSource] = entry.source;
  return snapshot;
}

// Synchronous fan-out (e.g. bootstrap subscribers) can share one freshness
// check. Close admission *before* submitting stat, so a later call cannot
// join a probe started before an external manifest replacement. Only the
// committed entry is shared — ownCommitted still runs for every caller.
function readCommitted(ctx) {
  const pending = pendingProbes.get(ctx.home);
  if (pending) return pending;
  const probe = Promise.resolve().then(() => {
    pendingProbes.delete(ctx.home);
    return probeCommitted(ctx);
  });
  pendingProbes.set(ctx.home, probe);
  return probe;
}

async function probeCommitted(ctx) {
  const stamp = await manifestStamp(ctx);
  const cached = committedByHome.get(ctx.home);
  if (cached && cached.stamp === stamp && cached.generation === checkpointCacheGeneration(ctx.threadsDir)
      && Date.now() - cached.loadedAt < 30_000) return cached;
  // Only cold/externally changed loads coalesce. Reads never join the write
  // queue and can observe the previous committed revision during a slow write.
  const loading = loadingByHome.get(ctx.home);
  if (loading) {
    // A later reader may see a replacement even after this load's final
    // stat was submitted. Its observation invalidates this attempt for all.
    loading.stamps.add(stamp);
    return loading.promise;
  }
  const stamps = new Set();
  const current = currentRequestContext();
  const context = current?.home === ctx.home ? current : createRequestContext({ ...current, home: ctx.home });
  const promise = runWithRequestContext(context, async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      stamps.clear();
      const before = attempt === 0 ? stamp : await manifestStamp(ctx);
      stamps.add(before);
      const generation = checkpointCacheGeneration(ctx.threadsDir);
      const previous = committedByHome.get(ctx.home);
      const previousChats = previous?.generation === generation ? previous.state.chats : [];
      let state, failure;
      try { state = await readSnapshot({ home: ctx.home, previousChats }); }
      catch (error) { failure = error; }
      // Checkpoints can be invalidated independently of state.json. Never
      // stamp a stale transcript (or a stale read error) with a newer generation.
      const after = await manifestStamp(ctx);
      if (stamps.size !== 1 || before !== after || generation !== checkpointCacheGeneration(ctx.threadsDir)
          || previous !== committedByHome.get(ctx.home)) continue;
      if (failure) throw failure;
      const reusable = new Set(previousChats);
      const unchanged = new Set(state.chats.filter(chat => reusable.has(chat)).map(chat => chat.id));
      return publishCommitted(ctx, state, after, unchanged, { refreshed: true });
    }
    throw Object.assign(new Error('State is changing; retry the read.'), { code: 'STATE_CONFLICT', statusCode: 409 });
  });
  loadingByHome.set(ctx.home, { stamps, promise });
  try { return await promise; }
  finally { if (loadingByHome.get(ctx.home)?.promise === promise) loadingByHome.delete(ctx.home); }
}

export async function readStateSnapshot({ persistRepair = true, home = getMeloHome() } = {}) {
  const ctx = captureLoadContext(home);
  if (persistRepair) return updateStateAtomically(() => {}, { home: ctx.home });
  return ownCommitted(await readCommitted(ctx));
}

export function loadState({ home = getMeloHome() } = {}) {
  return readStateSnapshot({ persistRepair: false, home });
}

/**
 * Persist state to disk.
 *
 * @param {object} state — desktop state to persist.
 * @param {object} [options]
 *   • ctx — full captured load context `{ home, stateFilePath,
 *     threadsDir, getAgentMarkdownPaths }`. CLAUDE.md §6: lets callers
 *     like readStateSnapshot's repair-save tunnel the home captured at
 *     the top of the load chain through the entire async write path
 *     (state.json AND thread checkpoints), even if env flips during
 *     the await. Falls back to lazy resolution for callers without a
 *     ctx of their own (e.g. desktopStore's updateStateAtomically).
 *   • capturedStatePath — DEPRECATED in favor of `ctx`; kept for any
 *     caller still using the older shape from fix-5.
 */
export async function persistStateAtomically(state, { ctx = null, capturedStatePath = null, _writeState = atomicWriteJson } = {}) {
  ctx = ctx || captureLoadContext(capturedStatePath ? dirname(dirname(capturedStatePath)) : getMeloHome());
  // The JS queue is process-local. Take an OS-backed, crash-released lease
  // through publication and pruning. Never block the event loop waiting on it.
  await mkdir(dirname(ctx.stateFilePath), { recursive:true });
  const lease = new DatabaseSync(join(dirname(ctx.stateFilePath), 'manifest-lock.sqlite'), {timeout:0});
  try {
    try { lease.exec('BEGIN IMMEDIATE'); }
    catch (error) { if (error.errcode === 5 || error.errcode === 6) throw stateConflict(); throw error; }
    return await commitState(state, ctx, _writeState);
  } finally { lease.close(); }
}

async function commitState(state, ctx, write) {
  const unchanged = Number(state._storageFormat) >= 2 && !state[snapshotSource]?.requiresRepair
    ? unchangedChats(state, state[snapshotSource]?.base) : new Set();
  const plan = await prepareCommit(ctx, state[snapshotSource], state.chats, unchanged);
  const { planMigration } = plan;
  if (Array.isArray(state.chatRuns)) {
    const chatIds = new Set(state.chats.map(chat => chat.id));
    state.chatRuns = state.chatRuns.filter(run => chatIds.has(run.chatId));
  }
  compactChatRuns(state, state[snapshotSource]?.committedRuns, ctx.home);
  if (!(Number(state._storageFormat) >= 2)) await backupLegacyState(ctx);
  if (state._storageFormat !== 3) await backupAgentState(ctx);
  const { keepThreadIds } = await measureStage('state.threads.persist', () => persistChatThreads(state.chats, { threadsDir: ctx.threadsDir, unchanged, planMigration }));
  const next = { ...state, ...serializeAgentState(state), _storageFormat: 3, _revision: (Number(state._revision) || 0) + 1,
    chats: state.chats.map(serializeChatForPersistence) };
  next._chatIndexHash = referenceDigest(next.chats);
  next._previousManifestHash = plan.backup ? fingerprint(JSON.stringify(plan.backup, null, 2) + '\n') : null;
  await validateManifest(next, ctx);
  await verifyCommittedThreads(next.chats.filter(chat => !unchanged.has(chat.id)), ctx.threadsDir);
  // The manifest is the commit point: a failed write cannot publish staged
  // message files, and the previous committed checkpoints still exist.
  try {
    await measureStage('state.manifest.commit', () => publishManifest(ctx, plan, next, write));
  } catch (error) {
    if (!planMigration && error.code !== 'STATE_CONFLICT') {
      const checkpoints = [...new Set([...(plan.interrupted || []), ...keepThreadIds.filter(id => !plan.retired.has(id))])];
      if (checkpoints.length) await atomicWriteJson(migrationPath(ctx), {source:fingerprint(plan.raw), checkpoints})
        .catch(failure => console.warn('Staged checkpoints retained:', failure.message));
    }
    throw error;
  }
  state._storageFormat = next._storageFormat;
  state._revision = next._revision;
  state._chatIndexHash = next._chatIndexHash;
  state._previousManifestHash = next._previousManifestHash;
  state[snapshotSource] = { home: ctx.home, fingerprint: fingerprint(`${JSON.stringify(next, null, 2)}\n`), requiresRepair: false, committedRuns: structuredClone(state.chatRuns || []) };
  // Publish the same Agent representation that reached disk, while retaining
  // full runtime transcripts (the manifest contains checkpoint references only).
  const published = publishCommitted(ctx, {
    ...next, chats: state.chats, [snapshotSource]: state[snapshotSource],
  }, await manifestStamp(ctx), unchanged);
  state[snapshotSource] = published.source;
  try {
    if (!dispatchDerivedCommit(ctx.home, next._revision)) measureStageSync('memory.index', () => syncDerivedSnapshot(published.state, ctx));
  } catch (error) {
    console.warn(`Derived snapshot deferred: ${error.message}`);
  }
  try {
    // Rotation and deletion are post-commit work. A failed deletion must
    // leave both the live version and the prior backup byte-for-byte intact.
    const stillCurrent = async () => {
      const raw = await optionalBytes(ctx.stateFilePath);
      return raw !== undefined && fingerprint(raw) === state[snapshotSource].fingerprint;
    };
    if (!await stillCurrent() || await optionalBytes(previousManifest(ctx)) !== plan.previous) throw stateConflict();
    if (plan.displaced) {
      await preservePredecessor(ctx, plan.previous);
      if (!await stillCurrent()) throw stateConflict();
    }
    if (plan.backup === null) await rm(previousManifest(ctx), {force:true});
    else if (plan.backup) await atomicWriteJson(previousManifest(ctx), plan.backup);
    const keep = [...keepThreadIds, ...await preservedCheckpoints(ctx), ...(plan.backup?.chats || []).map(c => c.checkpointId).filter(Boolean)];
    if (!await stillCurrent()) throw stateConflict();
    await pruneThreadCheckpoints(keep, { threadsDir: ctx.threadsDir, retired: plan.retired, cleared: plan.cleared });
    if (planMigration || plan.interrupted) await rm(migrationPath(ctx), { force: true });
  } catch (error) {
    console.warn(`Checkpoint cleanup deferred: ${error.message}`);
  }
}

// Legacy initialization/import API. Never silently accept a stale loaded snapshot.
// Production business mutations use updateStateAtomically; see architecture boundary tests.
export async function saveState(state, { ctx = null, capturedStatePath = null } = {}) {
  const source = state[snapshotSource];
  const home = ctx?.home || (capturedStatePath ? dirname(dirname(capturedStatePath)) : source?.home || getMeloHome());
  const captured = ctx || captureLoadContext(home);
  return enqueueStateWrite(async () => {
    if (source) {
      const current = await readFile(captured.stateFilePath, 'utf8').catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (source.home !== home || (current === null ? null : fingerprint(current)) !== source.fingerprint) {
        const error = new Error('State changed since this snapshot was read. Use updateStateAtomically.');
        error.code = 'STATE_CONFLICT';
        error.statusCode = 409;
        throw error;
      }
    }
    await persistStateAtomically(state, { ctx: captured, capturedStatePath });
    state[snapshotSource] = committedByHome.get(captured.home)?.source || state[snapshotSource];
    return state;
  }, { home });
}

export function enqueueStateWrite(work, { home = getMeloHome() } = {}) {
  let key = resolve(home);
  try { key = realpathSync(key); } catch {}
  const current = currentRequestContext();
  const context = current?.home === home ? current : createRequestContext({ ...current, home });
  const queued = startStage('state.queue.wait');
  const result = (stateQueues.get(key) || Promise.resolve()).catch(() => {}).then(() => { queued(); return runWithRequestContext(context, work); });
  stateQueues.set(key, result);
  const cleanup = () => { if (stateQueues.get(key) === result) stateQueues.delete(key); };
  result.then(cleanup, cleanup);
  return result;
}

// Order the final admission and the start of an effect with settings changes.
// authorize sees a private committed snapshot. It cannot replace persisted
// state. start must initiate the operation synchronously, returning a promise
// whose network/process lifetime is outside the state queue.
export function startAuthorizedEffect({ home = getMeloHome(), authorize, start }) {
  const ctx = captureLoadContext(home);
  return enqueueStateWrite(async () => {
    const snapshot = ownCommitted(await readCommitted(ctx));
    const authorized = authorize(snapshot);
    const pending = start(authorized);
    return { authorized, pending };
  }, { home: ctx.home });
}

export async function updateStateAtomically(mutator, { home = getMeloHome() } = {}) {
  const ctx = captureLoadContext(home);
  return enqueueStateWrite(async () => {
    const latestState = ensureSelectedEntities(
      ownCommitted(await readCommitted(ctx)),
    );
    if (!isMarkdownSyncedFor(ctx.home)) markSyncedFor(ctx.home);
    const before = measureStageSync('state.compare.before', () => metadataJson(latestState));
    const source = latestState[snapshotSource];
    const candidateState = await mutator(latestState);
    const nextState = ensureSelectedEntities(candidateState || latestState);
    // A replacement object (including structuredClone) must use this read version.
    nextState[snapshotSource] = source;
    // No-op commands (retries, empty cleanup, identical settings) do not
    // rewrite the manifest or rebuild derived indexes.
    if (nextState._storageFormat !== 3 || latestState[snapshotSource]?.requiresRepair || measureStageSync('state.compare.after', () => metadataJson(nextState)) !== before || unchangedChats(nextState, latestState[snapshotSource]?.base).size !== nextState.chats.length) {
      await persistStateAtomically(nextState, { ctx });
    }
    return nextState;
  }, { home: ctx.home });
}
