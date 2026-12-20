import { interruptionCode, toolEffect } from '../../shared/agent/toolEffects.js';
import { developmentSignals } from '../development/signals.js';
import { schedulePostTurnTask } from './postTurnTasks.js';
import { readFileSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, appendFile, writeFile, rename, readFile, readdir, stat, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { traceOperation, expiredTraces, TRACE_LIMITS } from '../../shared/agent/trace.js';

const buildInfo = (() => {
  try {
    const root = new URL('../../', import.meta.url);
    const manifest = JSON.parse(readFileSync(new URL('shared/agent/dist/manifest.json', root), 'utf8'));
    const verified = createHash('sha256').update(readFileSync(new URL('shared/agent/dist/agent-core.js',root))).digest('hex') === manifest.sha256 &&
      Object.keys(manifest.sources || {}).length > 0 && Object.entries(manifest.sources).every(([path, digest]) => createHash('sha256').update(readFileSync(new URL(path, root))).digest('hex') === digest);
    return { coreBundleHash: manifest.sha256, sourceManifestVerified: verified, runtimeVersion: process.version };
  } catch { return { coreBundleHash: null, sourceManifestVerified: false, runtimeVersion: process.version }; }
})();
const scope = new AsyncLocalStorage();
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
const bounded = (work, ms = TRACE_LIMITS.flushMs) => new Promise(resolve => {
  const timer = setTimeout(() => resolve(false), ms);
  Promise.resolve(work).then(() => { clearTimeout(timer); resolve(true); }, () => { clearTimeout(timer); resolve(false); });
});
// A foreground turn may return while its trace is still draining. Offline readers
// and owners deleting an isolated home can wait for that home's durable manifest.
const finalizingByHome = new Map();
export async function waitForLoopTraceWrites(home) {
  const key = resolve(home);
  while (finalizingByHome.has(key)) await Promise.all(finalizingByHome.get(key));
}
export const currentLoopTrace = () => scope.getStore() || null;
export function createLoopTrace({ home, traceId = randomUUID(), runId = traceId, host = 'node', clock = () => performance.now(), io = {}, limits = {} }) {
  if (!home || !validId(traceId) || !validId(runId)) throw new Error('Invalid local trace destination.');
  const storage = { mkdir, appendFile, writeFile, rename, ...io };
  const directory = join(home, 'traces', traceId);
  const quota = { ...TRACE_LIMITS, ...limits };
  let state = traceOperation({ action: 'create', context: { traceId, runId, scopeId: 'chat', spanId: runId }, now: clock(), maxEvents: quota.maxEvents }).trace;
  let writes = Promise.resolve(), queued = 0, bytes = 0, lost = 0, mediaOmitted = false, incomplete = false, finished = false, capped = false;
  const problems = new Set();
  let batch = null, directoryReady = false, finishWait;
  const savedArtifacts = new Set();
  function lostWrites(count) {
    incomplete = true;
    lost += count;
    problems.add('io_error');
  }
  function enqueue(line, artifact) {
    if (!batch) {
      const entries = [];
      batch = entries;
      writes = writes.then(async () => {
        batch = null;
        // Events submitted together share their directory lookup and JSONL append.
        // Store artifacts first so every appended reference is already readable.
        if (!directoryReady) {
          await storage.mkdir(join(directory, 'artifacts'), { recursive: true, mode: 0o700 });
          directoryReady = true;
        }
        const lines = [];
        for (const entry of entries) {
          const item = entry.artifact;
          if (item && !savedArtifacts.has(item.ref)) {
            try {
              await storage.writeFile(join(directory, item.ref), item.json, { mode: 0o600, flag: 'wx' });
            } catch (error) {
              if (error.code !== 'EEXIST') { lostWrites(1); continue; }
            }
            savedArtifacts.add(item.ref);
          }
          lines.push(entry.line);
        }
        if (lines.length) {
          try { await storage.appendFile(join(directory, 'events.jsonl'), lines.join(''), { mode: 0o600 }); }
          catch { lostWrites(lines.length); }
        }
      }).catch(() => lostWrites(entries.length)).finally(() => { queued -= entries.length; });
    }
    batch.push({ line, artifact });
  }
  const root = { traceId, runId, host, directory, manifest: null,
    get state() { return state; },
    get closed() { return finished; },
    get pending() { return writes; },
    record(event, context = { runId, scopeId: 'chat', spanId: runId }) {
      if (finished) return null;
      try {
        const value = traceOperation({ action: 'append', trace: state, context: { traceId, ...context }, event, now: Math.max(state.lastMono, clock()), at: new Date().toISOString() });
        state = value.trace;
        if (!value.record) return null;
        const record = value.record;
        let artifact = null;
        if (value.artifact) {
          const hash = createHash('sha256').update(value.artifact.json).digest('hex');
          const ref = 'artifacts/' + hash + '.json';
          artifact = { ref, json: value.artifact.json };
          record.data = { ...record.data, contentRef: ref, contentSha256: hash, contentBytes: Buffer.byteLength(value.artifact.json) };
        }
        mediaOmitted ||= record.capture.mediaOmitted;
        incomplete ||= record.capture.truncated;
        if (capped && event.type !== 'run.finished') { lost++; return null; }
        let line = JSON.stringify(record) + '\n';
        const size = Buffer.byteLength(line) + (artifact ? Buffer.byteLength(artifact.json) : 0);
        if (queued >= quota.maxQueue || bytes + size > quota.maxRunBytes - 8192 && event.type !== 'run.finished') {
          incomplete = true; lost++; capped = true; problems.add(queued >= quota.maxQueue ? 'queue_limit' : 'run_byte_limit');
          const gap = traceOperation({ action: 'append', trace: state, context, event: { type: 'trace.truncated', data: { reason: [...problems].at(-1) } }, now: Math.max(state.lastMono, clock()), at: new Date().toISOString() });
          state = gap.trace;
          if (gap.record) { line = JSON.stringify(gap.record) + '\n'; artifact = null; }
          else return null;
        }
        bytes += Buffer.byteLength(line) + (artifact ? Buffer.byteLength(artifact.json) : 0); queued++;
        enqueue(line, artifact);
        return record;
      } catch { incomplete = true; lost++; problems.add('invalid_event'); return null; }
    },
    async flush({ beforeDispatch = false } = {}) {
      const ok = await bounded(writes, quota.flushMs);
      if (!ok && beforeDispatch) { incomplete = true; problems.add('write_timeout'); }
      return ok;
    },
    finish(data = {}) {
      if (finished) return root.manifest ? Promise.resolve(root.manifest) : finishWait;
      root.record({ type: 'run.finished', data }, { runId, scopeId: 'chat', spanId: runId });
      finished = true;
      const finishedAt = new Date().toISOString();
      const snapshot = (complete, issues) => ({
        schemaVersion: 1, traceId, runId, host, status: data.outcome || 'unknown', finishedAt,
        complete, droppedEvents: lost, problems: issues, bytes, lastSequence: state.sequence,
        replayability: { policy: complete, text: 'requires_artifact_validation', multimodal: mediaOmitted ? 'unavailable' : 'not_captured' }, pinned: false,
      });
      const key = resolve(home);
      const pending = finalizingByHome.get(key) || new Set();
      finalizingByHome.set(key, pending);
      writes = writes.then(async () => {
        const manifest = snapshot(!incomplete && !lost, [...problems]);
        try {
          await storage.writeFile(join(directory, 'manifest.json.tmp'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
          await storage.rename(join(directory, 'manifest.json.tmp'), join(directory, 'manifest.json'));
          root.manifest = manifest;
        } catch {
          problems.add('manifest_io_error');
          root.manifest = snapshot(false, [...problems]);
        }
      }).finally(() => {
        pending.delete(writes);
        if (!pending.size) finalizingByHome.delete(key);
      });
      pending.add(writes);
      finishWait = bounded(writes, quota.flushMs).then(ok => ok ? root.manifest : snapshot(false, [...problems, 'write_pending']));
      return finishWait;
    },
  };
  return root;
}
export function traceEvent(type, data = {}, payload, fields = {}) {
  const current = scope.getStore(); if (!current) return null;
  return current.root.record({ type, data, ...(payload === undefined ? {} : { payload }), ...fields }, current.context);
}
async function traceFlush() { return scope.getStore()?.root.flush({ beforeDispatch: true }); }
export async function withLoopTrace({ home, runId = randomUUID(), kind = 'chat', goal, metadata = {} } = {}, work) {
  const inherited = scope.getStore();
  const parent = inherited?.root.closed ? null : inherited;
  if (!parent && !home) return work();
  const releaseRevision = process.env.MELO_RELEASE_REVISION;
  const logicalRunId = runId;
  // Request identity permits punctuation the storage ID grammar rejects.
  // Keep the run stable across retries while the trace ID stays unique.
  if (!validId(runId)) runId = createHash('sha256').update(String(runId)).digest('hex');
  const root = parent?.root || createLoopTrace({ home, runId });
  const context = { runId, logicalRunId, scopeId: kind, spanId: runId, parentRunId: parent?.context.runId || null, parentSpanId: parent?.context.spanId || null };
  return scope.run({ root, context }, async () => {
    traceEvent('run.started', { ...metadata, host: 'node', kind, ...buildInfo,
      localObservation: kind === 'chat' && metadata.localObservation !== false,
      releaseRevision: /^[a-f0-9]{40}$/.test(releaseRevision || '') ? releaseRevision : null }, { goal });
    try {
      const result = await work();
      const completion = result?.normalizedReply?.completion || result?.meta?.completion || result?.completion;
      const outcome = completion?.outcome || 'unknown';
      if (parent) { traceEvent('run.finished', { outcome, completion: completion || null }); await root.flush(); }
      else await root.finish({ outcome, completion: completion || null });
      return result;
    } catch (error) {
      const data = { outcome: error?.name === 'AbortError' || error?.code === 'ABORTED' ? 'cancelled' : 'failed', code: error?.code || error?.name || 'ERROR' };
      if (parent) { traceEvent('run.finished', data); await root.flush(); } else await root.finish(data);
      throw error;
    } finally {
      if (!parent) {
        if (kind === 'chat' && metadata.localObservation !== false && !metadata.simulated) {
          schedulePostTurnTask(home, async () => {
            await root.pending;
            if (root.manifest?.complete) await developmentSignals(home).scan({
              traceId: root.traceId, background: true, trustedRevision: releaseRevision,
            });
          }, {label:'development-signals'});
        }
        await pruneLocalTraces(home).catch(() => {});
      }
    }
  });
}
export async function traceModelCall(options, work, { offlineReplay = false } = {}) {
  const parent = scope.getStore(); if (!parent || parent.modelSpan) return work(options);
  const spanId = parent.context.runId + ':model:' + randomUUID();
  const context = { ...parent.context, spanId, parentSpanId: parent.context.spanId };
  return scope.run({ ...parent, context, modelSpan: spanId }, async () => {
    const started = performance.now(); let first = null;
    const snapshot = { instructions: options.systemPrompt, messages: options.messages, tools: options.tools ?? options.functionTools ?? options.toolDefinitions ?? null, nativeWebSearchEnabled: options.nativeWebSearchEnabled ?? null, purpose: options.purpose || 'loop' };
    traceEvent('context.snapshot', { source: 'model-adapter', skillsCapturedInInstructions: true }, snapshot);
    traceEvent('capabilities.snapshot', { source: 'model-adapter', purpose: options.purpose || 'loop', toolSchemaCaptured: Array.isArray(snapshot.tools) }, { tools: snapshot.tools });
    traceEvent('model.request.prepared', { model: options.model || null, purpose: options.purpose || 'loop', usageOrigin: 'unknown' }, snapshot);
    traceEvent('model.request.started', { source: 'model-adapter', providerDispatch: 'unknown' });
    // A controlled offline replay can wait for every observation. Live model
    // dispatch retains its deadline and reports a missing ordering guarantee.
    if (offlineReplay) await parent.root.pending;
    else await traceFlush();
    const originalDelta = options.onDelta;
    const onDelta = typeof originalDelta === 'function' ? (...args) => { if (first == null && (args[0]?.delta || args[0]?.text)) first = performance.now() - started; return originalDelta(...args); } : undefined;
    try {
      const result = await work({ ...options, onDelta });
      traceEvent('model.response', { durationMs: performance.now() - started, firstEventMs: first, firstTextMs: first, usageOrigin: 'unknown' }, result);
      return result;
    } catch (error) { traceEvent('model.error', { durationMs: performance.now() - started, firstEventMs: first, firstTextMs: first, code: error?.code || error?.name || 'ERROR' }); throw error; }
  });
}
// A string cut inside a surrogate pair is not valid Unicode: a tool result truncated at the
// envelope cap, a page window, or text that already came that way from a file or a terminal.
// JSON.stringify writes the lone half as an escape that strict parsers refuse. Anthropic answers
// 400 "The request body is not valid JSON: no low surrogate in string", and because the string
// stays in the tool chain every later request of the run fails the same way (2026-11-10 audit).
// The wire copy replaces a lone half with U+FFFD; the stored conversation is not changed.
const wellFormedText = (key, value) => typeof value === 'string' && !value.isWellFormed() ? value.toWellFormed() : value;

/** Returns the serialized request; only the separate snapshot is redacted. */
export async function traceProviderPayload(payload) {
  const body = JSON.stringify(payload, wellFormedText);
  traceEvent('model.provider.payload', { source: 'provider-wire', model: payload.model || null }, payload);
  await traceFlush(); return body;
}
export async function traceToolCall(tool, args, options, work) {
  const parent = scope.getStore(); if (!parent) return work();
  const context = { ...parent.context, spanId: parent.context.runId + ':tool:' + (options.toolCallId || randomUUID()), parentSpanId: parent.context.spanId };
  const effect = toolEffect(tool?.id,args || {},tool || {});
  return scope.run({ ...parent, context, toolDispatch: { started:false, effect } }, async () => {
    traceEvent('tool.executor.requested', { callId: options.toolCallId || null, name: tool?.id || 'unknown' }, args);
    try {
      const result = await work();
      const started = scope.getStore().toolDispatch.started && result?.meta?.executionStarted !== false;
      const unknown = interruptionCode(result) || result?.meta?.outcome === 'uncertain';
      traceEvent('tool.result', { callId: options.toolCallId || null, name: tool?.id || 'unknown', ok: result?.ok === true,
        ...(result?.meta?.replayed === true && {replayed:true}),
        ...([result?.code,result?.error,result?.meta?.code].includes('FILE_OUTCOME_UNKNOWN') && {fileUnconfirmed:true}),
        effectState: !started ? 'not_started' : unknown ? 'unknown' : result?.ok ? 'returned' : 'error_returned' }, result);
      return result;
    } catch (error) { traceEvent('tool.result', { callId: options.toolCallId || null, name: tool?.id || 'unknown', ok: false, effectState: scope.getStore().toolDispatch.started ? 'unknown' : 'not_started', code: error?.code || 'EXECUTOR_ERROR' }); throw error; }
  });
}
export async function prepareToolDispatch(name) {
  traceEvent('tool.dispatch.prepared', { name });
  await traceFlush();
}
export function traceToolDispatch(name) {
  const current = scope.getStore(); if (current?.toolDispatch) current.toolDispatch.started = true;
  const effect = current?.toolDispatch?.effect;
  traceEvent('tool.dispatch.started', { name, effectState: 'dispatched', write: effect === 'write',
    readOnly: effect === 'read' || effect === 'compute' });
}
export async function pruneLocalTraces(home, { now = Date.now(), limits = TRACE_LIMITS } = {}) {
  const base = join(home, 'traces');
  const directories = await readdir(base, { withFileTypes: true }).catch(() => []);
  const manifests = [];
  for (const entry of directories) {
    if (!entry.isDirectory() || !validId(entry.name)) continue;
    try {
      const manifest = JSON.parse(await readFile(join(base, entry.name, 'manifest.json'), 'utf8'));
      if (manifest.traceId === entry.name) manifests.push(manifest);
    } catch { /* Active or incomplete manifests do not participate. */ }
  }
  for (const traceId of expiredTraces(manifests, now, limits)) {
    await rm(join(base, traceId), { recursive: true, force: true });
  }
}
export async function readLocalTrace(directory) {
  if ((await stat(join(directory, 'events.jsonl'))).size > TRACE_LIMITS.maxRunBytes + 65536) throw new Error('Trace exceeds read budget.');
  const raw = await readFile(join(directory, 'events.jsonl'), 'utf8');
  if (Buffer.byteLength(raw) > TRACE_LIMITS.maxRunBytes + 65536) throw new Error('Trace exceeds read budget.');
  const events = [], errors = [];
  for (const [index, line] of raw.split('\n').entries()) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch { errors.push({ line: index + 1, code: 'INVALID_JSON_LINE' }); }
  }
  let manifest = null; try { manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')); } catch { errors.push({ code: 'MISSING_MANIFEST' }); }
  for (const event of events) if (event.data?.contentRef) {
    const ref = event.data.contentRef;
    if (!/^artifacts\/[a-f0-9]{64}\.json$/u.test(ref)) { errors.push({ code: 'INVALID_ARTIFACT_REFERENCE' }); continue; }
    try { const content = await readFile(join(directory, ref)); if (createHash('sha256').update(content).digest('hex') !== event.data.contentSha256) errors.push({ code: 'ARTIFACT_HASH_MISMATCH' }); }
    catch { errors.push({ code: 'MISSING_ARTIFACT' }); }
  }
  const ids = new Set(); let sequence = 0;
  for (const row of events) {
    if (row.schemaVersion !== 1 || ids.has(row.eventId) || row.sequence !== ++sequence) errors.push({ code: 'EVENT_IDENTITY_OR_GAP' });
    ids.add(row.eventId);
  }
  if (!manifest?.complete) errors.push({ code: 'INCOMPLETE_TRACE' });
  return { manifest, events, errors, complete: errors.length === 0 };
}
