// Only structural observations cross from a local trace into development.
// No prompt, model output, attachment, external tool name or original id is retained.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { TRACE_LIMITS } from '../../shared/agent/trace.js';
import { atomicJSON } from './store.js';

const revision = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const traceKey = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const hash = value => createHash('sha256').update(value).digest('hex');
const evidenceDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const validCase = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,119}$/.test(value) && !value.includes('..');
const categories = {
  contract_failure: 'Reproduce the pinned synthetic contract failure. Preserve the independent oracle, neighboring cases, and normal controls. Run the complete contract suite.',
  permission_mismatch: 'Investigate dispatch after a restriction. Test revocation during a wait, an allowed operation and a correct denial with the same fixtures.',
  duplicate_effect: 'Investigate multiple dispatches of one write. Verify receipt identity, child scopes, legitimate separate writes and replays.',
  budget_mismatch: 'Investigate inconsistent reservation receipts. Reproduce using isolated concurrent calls and verify the aggregate and each parent.',
  file_outcome_unknown: 'Investigate an unconfirmed file publication. Use temporary fixtures to check both versions, reconciliation and no automatic retry.',
  protocol_mismatch: 'Investigate tool dispatch after a rejected provider frame. Verify terminal evidence and zero execution with a valid control.',
  recovery_mismatch: 'Investigate re-execution while recovering prior work. Verify recovered receipts and allow only still-pending work.',
  image_plan_changed: 'Reproduce an in-flight image plan change. Count actual simulated requests, preserve results, require confirmation for changed instructions and verify replay.',
  unknown_effect: 'Reproduce a dispatched operation with an unknown outcome using a simulated endpoint. Verify reconciliation before retry and preserve legitimate operations.',
  incomplete_delivery: 'Reproduce a claimed completed action without evidence. Verify persistence, presentation and a normal delivery.',
  repeated_failure: 'Investigate recurring failed operations using isolated fixtures. Distinguish provider failure, refusal and genuine product regressions.',
  slow_turn: 'Measure repeated slow turns on controlled fixtures. Improve latency without dropping checks or changing results.',
  user_feedback: 'Investigate a user-reported outcome using a separately authorized synthetic reproduction. Do not infer a defect without evidence.',
};
const urgent = new Set(['unknown_effect', 'image_plan_changed', 'incomplete_delivery', 'contract_failure',
  'permission_mismatch', 'duplicate_effect', 'budget_mismatch', 'file_outcome_unknown', 'protocol_mismatch', 'recovery_mismatch']);
const checks = {
  image_plan_changed: 'src/services/chat/imageTurn.regression.test.js',
  permission_mismatch: 'shared/agent/turnAccess.test.js',
  duplicate_effect: 'src/services/task/operationLedger.regression.test.js',
  unknown_effect: 'src/runtime/turnEffects.test.js',
  budget_mismatch: 'shared/agent/budgetBridge.test.js',
  file_outcome_unknown: 'src/services/workspace/workspacePublication.test.js',
  protocol_mismatch: 'src/tools/toolProtocol.test.js',
  recovery_mismatch: 'src/services/chat/turnLifecycle.test.js',
  incomplete_delivery: 'shared/agent/completion.test.js',
};

// Only groups with an independent executable oracle can be replayed. The
// probe contains no trace ID, message, tool name or request-derived number.
const groups = {
  budget_mismatch:'budget', image_plan_changed:'image', duplicate_effect:'delivery',
  permission_mismatch:'access', recovery_mismatch:'recovery', file_outcome_unknown:'effect',
};
function syntheticProbe({kind,version}) {
  const group = groups[kind];
  if (!group) return;
  return { group, seed:Number.parseInt(hash(JSON.stringify(['probe-v1',kind,version])).slice(0,8),16) };
}

// Contract reports come only from the local verifier. The caller's evidence
// object may also contain diagnostics. Allow only these replay coordinates.
function contractId({kind, version, caseId, seed, evidenceHash}, legacy = false) {
  const fields = [kind,version,caseId,seed];
  if (!legacy) fields.push(evidenceHash);
  return 'signal_' + hash(JSON.stringify(fields)).slice(0,24);
}

function contractIssue({kind, caseId, seed, version, evidenceHash} = {}) {
  if (kind !== 'contract_failure' || !validCase(caseId) || !revision(version) ||
      !Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff || !evidenceDigest(evidenceHash)) {
    throw Error('Invalid contract evidence');
  }
  const id = contractId({kind,version,caseId,seed,evidenceHash});
  const at = new Date().toISOString();
  return { id, kind, domain:'contract', version, contract:{caseId,seed,evidenceHash}, risk:'high',
    status:'open', firstAt:at, lastAt:at, count:1, observations:0, recurrences:0 };
}
const queues = new Map();
const serialize = (key, fn) => {
  const pending = (queues.get(key) || Promise.resolve()).then(fn, fn);
  queues.set(key, pending);
  return pending.finally(() => { if (queues.get(key) === pending) queues.delete(key); });
};

async function localFile(path, limit) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw Error('Invalid local record');
    const data = await file.readFile('utf8');
    if (Buffer.byteLength(data) > limit) throw Error('Oversized local record');
    return data;
  } finally { await file.close(); }
}

// Inspect only the existing manifest and event stream. Never follow artifact
// references. A missing tail is not evidence of either success or failure.
async function observe(directory, id, since) {
  const folder = join(directory, id);
  if (!(await lstat(folder)).isDirectory()) throw Error('Invalid trace folder');
  const manifest = JSON.parse(await localFile(join(folder, 'manifest.json'), 65536));
  const time = Date.parse(manifest.finishedAt);
  if (!Number.isFinite(time) || manifest.traceId !== id) throw Error('Invalid trace identity');
  if (time < since) return null;
  if (manifest.schemaVersion !== 1 || manifest.complete !== true || manifest.droppedEvents !== 0 ||
      !Number.isSafeInteger(manifest.lastSequence) || manifest.lastSequence > TRACE_LIMITS.maxEvents + 1 ||
      !traceKey(manifest.runId) || manifest.lastSequence < 2) throw Error('Incomplete trace');
  const raw = await localFile(join(folder, 'events.jsonl'), TRACE_LIMITS.maxRunBytes + 65536);
  const events = raw.trimEnd().split('\n').map(line => JSON.parse(line));
  const first = events[0], last = events.at(-1);
  if (events.length !== manifest.lastSequence || first.type !== 'run.started' || last.type !== 'run.finished' ||
      first.runId !== manifest.runId || last.runId !== manifest.runId || last.data.outcome !== manifest.status ||
      events.some((row, i) => row.schemaVersion !== 1 || row.traceId !== id || row.sequence !== i+1 ||
        row.eventId !== id+'/'+(i+1) || row.type === 'trace.truncated' || row.capture?.truncated)) throw Error('Invalid trace sequence');
  if (!Number.isFinite(Date.parse(first.at)) || Date.parse(first.at) > time ||
      !Number.isFinite(last.elapsedMs) || last.elapsedMs < 0) throw Error('Invalid trace time');
  if (Date.parse(first.at) < since || first.data.kind !== 'chat' || first.data.host !== 'node' ||
      first.data.simulated || first.data.localObservation !== true) return null;
  const version = revision(first.data.releaseRevision) ? first.data.releaseRevision :
    first.data.sourceManifestVerified === true && evidenceDigest(first.data.coreBundleHash) ? first.data.coreBundleHash : 'unknown';
  // A rejected plan, exhausted budget, denied operation or a replayed
  // receipt alone is a working guard. Look for a contradictory dispatch
  // in that same execution, never another turn or member's result.
  const causes = new Set(), dispatch = new Map(), writes = new Set(), rejected = new Set();
  let failed = 0, modified = false, image = false, tool = false, toolsOff = false, imagesOff = false, offline = false;
  for (const {type,runId,spanId,data} of events) {
    if (type === 'authority.tightened' && runId === manifest.runId) {
      toolsOff ||= data.tools === true;
      imagesOff ||= data.images === true;
      offline ||= data.offline === true;
    }
    if (type === 'protocol.rejected') rejected.add(runId);
    if (type === 'model.request.started') rejected.delete(runId);
    if (type === 'budget.snapshot' && data.claimIssue === true) causes.add('budget_mismatch');
    if (type === 'image.plan.changed' && runId === manifest.runId) modified = true;
    if (type === 'image.dispatch.started') {
      image = true;
      if (modified) causes.add('image_plan_changed');
      if (toolsOff || imagesOff || (offline && data.remote === true)) causes.add('permission_mismatch');
    }
    const span = JSON.stringify([runId,spanId]);
    if (type === 'tool.dispatch.started') {
      if (rejected.has(runId)) causes.add('protocol_mismatch');
      if (toolsOff) causes.add('permission_mismatch');
      if (data.write === true) {
        if (writes.has(span)) causes.add('duplicate_effect');
        writes.add(span);
      }
      tool = true;
      dispatch.set(span, data.readOnly === true);
    }
    if (type !== 'tool.result' || !dispatch.has(span)) continue;
    const readOnly = dispatch.get(span);
    dispatch.delete(span);
    if (data.effectState === 'not_started') { writes.delete(span); continue; }
    if (data.replayed === true) causes.add('recovery_mismatch');
    if (data.effectState === 'unknown' && !readOnly) {
      causes.add(data.fileUnconfirmed === true ? 'file_outcome_unknown' : 'unknown_effect');
    }
    if (data.effectState === 'error_returned') failed++;
  }
  // Even a complete trace cannot establish delivery for a dispatch with no
  // matching receipt. Read-only interruptions cannot represent a mutation.
  if ([...dispatch.values()].some(readOnly => !readOnly)) causes.add('unknown_effect');
  const result = last.data.completion;
  if (result?.outcome === 'completed' && result.kind === 'action' && result.completedSteps > 0) {
    const ids = Array.isArray(result.evidenceIds) ? result.evidenceIds.filter(id => typeof id === 'string' && id.trim()) : [];
    if (new Set(ids).size < result.completedSteps) causes.add('incomplete_delivery');
  }
  if (manifest.status !== 'cancelled' && (failed >= 2 || manifest.status === 'failed' && failed > 0)) causes.add('repeated_failure');
  const domain = image || modified ? 'image' : tool ? 'tool' : 'reply';
  const completed = manifest.status === 'completed' && !causes.size && (!result || result.outcome === 'completed');
  return { key: hash(JSON.stringify([version,first.data.chatId || '',manifest.runId])), time, version, domain,
    completed, duration: Math.round(last.elapsedMs), causes: [...causes] };
}

const empty = () => ({ enabled: false, since: 0, issues: [], recent: [], invalid: [] });
// Do not expose arbitrary keys from a local JSON record, even if the
// record predates this projection. Never rehydrate a trace payload.
function projectIssue(row) {
  const { id,kind,version,domain,status,count,firstAt,lastAt,observations,recurrences,jobId,releaseSha,releasedAt } = row;
  const iso = value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
  const validCount = value => Number.isSafeInteger(value) && value >= 0;
  if (typeof id !== 'string' || typeof kind !== 'string' || !/^signal_[a-f0-9]{24}$/.test(id) || !Object.hasOwn(categories,kind) ||
      !(revision(version) || evidenceDigest(version) || version === 'unknown') ||
      !['image','tool','reply','contract'].includes(domain) || !['open','linked','watching','reopened'].includes(status) ||
      ![count,observations,recurrences].every(validCount) || !iso(firstAt) || !iso(lastAt) ||
      (jobId !== undefined && (typeof jobId !== 'string' || !/^dev_[a-f0-9-]{36}$/.test(jobId))) ||
      (releaseSha !== undefined && (!revision(releaseSha) || !validCount(releasedAt)))) throw Error('Invalid local issue');
  const clean = {id,kind,version,domain,status,count,firstAt,lastAt,observations,recurrences,
    risk:urgent.has(kind) ? 'high' : 'normal', ...(jobId && {jobId}), ...(releaseSha && {releaseSha,releasedAt})};
  if (kind === 'contract_failure') {
    const evidence = {...row.contract,kind,version};
    const checked = contractIssue(evidence);
    // Legacy receipts lacked the evidence digest in the ID. Keep their IDs
    // and job bindings readable, without assigning them to a different proof.
    if (domain !== 'contract' || (checked.id !== id && contractId(evidence,true) !== id)) throw Error('Contract identity changed');
    clean.contract = checked.contract;
  } else if (id !== 'signal_'+hash([kind,domain,version].join('/')).slice(0,24)) throw Error('Signal identity changed');
  return clean;
}
const view = state => ({ enabled:state.enabled, issues:state.issues, invalid:state.invalid.length });
function register(state, sample, feedback, trustedRevision) {
  const { key, domain, version, time } = sample;
  const seen = state.recent.find(row => row.key === key);
  if (seen && (!feedback || seen.feedback)) return;
  const causes = new Set(seen ? [] : sample.causes);
  // A blocked plan is a successful guard, not an incident. The user can
  // still request an investigation of this particular interruption.
  if (feedback) causes.add('user_feedback');
  const similar = state.recent.filter(row => row.domain === domain && row.version === version && row.time <= time);
  const durations = similar.filter(row=>row.completed && row.duration > 0).slice(-30).map(row => row.duration).sort((a,b)=>a-b);
  if (!seen && sample.completed && durations.length >= 5 && sample.duration > durations[Math.floor(durations.length/2)] * 1.5) causes.add('slow_turn');
  if (seen) seen.feedback = true;
  else {
    state.recent.push({ ...sample, causes:[...causes], feedback });
    state.recent = state.recent.slice(-TRACE_LIMITS.maxRuns*3);
  }
  for (const issue of state.issues) {
    if (seen || !revision(trustedRevision) || version !== trustedRevision || issue.domain !== domain ||
        (!sample.completed && !causes.has(issue.kind)) || issue.releaseSha !== version || time < issue.releasedAt ||
        !['watching','reopened'].includes(issue.status)) continue;
    issue.observations++;
    if (causes.has(issue.kind)) {
      issue.recurrences++;
      issue.status = 'reopened';
      issue.lastAt = new Date(time).toISOString();
    }
  }
  for (const kind of causes) {
    if (state.issues.some(row => row.kind === kind && row.domain === domain && row.releaseSha === version)) continue;
    const existing = state.issues.find(row => row.kind === kind && row.domain === domain && row.version === version);
    const at = new Date(time).toISOString();
    if (existing) {
      existing.count++;
      if (at > existing.lastAt) existing.lastAt = at;
      continue;
    }
    const prior = similar.filter(row => row.causes.includes(kind));
    if (['slow_turn','repeated_failure'].includes(kind) && prior.length < 2) continue;
    state.issues.unshift({ id: 'signal_'+hash([kind,domain,version].join('/')).slice(0,24), kind, domain, version,
      risk:urgent.has(kind) ? 'high' : 'normal', status:'open', count:prior.length+1,
      firstAt:new Date(prior[0]?.time ?? time).toISOString(), lastAt:at, observations:0, recurrences:0 });
  }
}

export function developmentSignals(home) {
  const root = resolve(home), base = join(root,'development'), path = join(base,'signals.json'), traces = join(root,'traces');
  const read = async () => {
    try {
      if (!(await lstat(base)).isDirectory()) throw Error('Invalid development directory');
      const state = JSON.parse(await localFile(path, 4*1024*1024));
      if (typeof state?.enabled !== 'boolean' || !Number.isFinite(state.since) || state.since < 0 ||
          ![state.issues,state.recent,state.invalid].every(Array.isArray)) throw Error('Invalid observation state');
      state.issues = state.issues.map(projectIssue);
      return state;
    } catch (error) {
      if (error.code === 'ENOENT') return empty();
      throw Error('Local observation state is invalid or unavailable.');
    }
  };
  const persist = async state => {
    if (Buffer.byteLength(JSON.stringify(state,null,2)) + 1 > 4*1024*1024) throw Error('Local observation storage is full.');
    await mkdir(base,{recursive:true,mode:0o700});
    if (!(await lstat(base)).isDirectory()) throw Error('Invalid development directory');
    await atomicJSON(path,state);
    return view(state);
  };
  const update = fn => serialize(path, async () => fn(await read()));
  const lookup = (state, id) => {
    const item = state.issues.find(row => row.id === id);
    if (!item || !Object.hasOwn(categories,item.kind)) throw Error('Unknown improvement issue');
    return item;
  };
  return {
    snapshot: () => update(view),
    registerContract: report => update(async state => {
      const issue = contractIssue(report);
      const existing = state.issues.find(row => row.kind === issue.kind && row.version === issue.version &&
        row.contract.caseId === issue.contract.caseId && row.contract.seed === issue.contract.seed &&
        row.contract.evidenceHash === issue.contract.evidenceHash);
      if (existing) return existing;
      state.issues.unshift(issue);
      await persist(state);
      return issue;
    }),
    configure: enabled => update(state => {
      if (typeof enabled !== 'boolean') throw Error('Expected a boolean observation setting');
      if (enabled !== state.enabled) state.since = Date.now();
      state.enabled = enabled;
      return persist(state);
    }),
    scan: ({traceId,feedback=false,background=false,trustedRevision} = {}) => update(async state => {
      if (traceId !== undefined && !traceKey(traceId) || feedback && !traceId || typeof feedback !== 'boolean') throw Error('Invalid trace selection');
      if (!state.enabled && !feedback) {
        if (traceId && !background) throw Error('Local observation is disabled. Select a trace for explicit feedback.');
        return view(state);
      }
      let rows;
      try {
        if (!(await lstat(traces)).isDirectory()) throw Error('Invalid trace root');
        rows = await readdir(traces,{withFileTypes:true});
      }
      catch (error) { if (error.code==='ENOENT' && !traceId) return view(state); throw Error('Local trace unavailable'); }
      const ids = rows.filter(r=>r.isDirectory() && traceKey(r.name)).map(r=>r.name);
      if (traceId && !ids.includes(traceId)) throw Error('Local trace unavailable');
      const samples = [];
      for (const id of traceId ? [traceId] : ids.slice(-TRACE_LIMITS.maxRuns)) {
        try {
          const sample = await observe(traces,id,feedback ? 0 : state.since);
          if (sample) samples.push(sample);
        } catch (error) {
          if (error.code==='ENOENT' && !traceId) continue;
          if (traceId && !background) throw Error('Trace incomplete or unavailable');
          if (!state.invalid.includes(hash(id))) state.invalid = [...state.invalid,hash(id)].slice(-TRACE_LIMITS.maxRuns);
        }
      }
      for (const sample of samples.sort((a,b)=>a.time-b.time)) register(state,sample,feedback,background ? trustedRevision : null);
      return persist(state);
    }),
    proposal: id => update(state => {
      const item = lookup(state,id);
      const proposal = { id:item.id, kind:item.kind, version:item.version, goal:categories[item.kind] };
      if (item.kind === 'contract_failure') {
        return { ...proposal, contract:item.contract, commands:[['node','scripts/verify-contracts.js']] };
      }
      const probe = syntheticProbe(item);
      if (probe) proposal.probe = probe;
      const test = checks[item.kind] || (item.domain === 'image' ? checks.image_plan_changed : 'src/runtime/loopTrace.test.js');
      return { ...proposal, commands:[['node','scripts/run-focused-tests.js',test]] };
    }),
    bind: (id,jobId) => update(state => {
      const item = lookup(state,id);
      if (!/^dev_[a-f0-9-]{36}$/.test(jobId) || (item.jobId && item.jobId !== jobId && item.status !== 'reopened')) throw Error('Invalid development job binding');
      if (item.jobId === jobId) return view(state);
      item.jobId = jobId;
      item.status = 'linked';
      return persist(state);
    }),
    released: (id,jobId,releaseSha) => update(state => {
      const item = lookup(state,id);
      if (!revision(releaseSha) || !jobId || item.jobId !== jobId) throw Error('Invalid release binding');
      if (item.releaseSha === releaseSha) return view(state);
      if (item.status !== 'linked') throw Error('Expected a linked development job');
      item.releaseSha = releaseSha;
      item.releasedAt = Date.now();
      item.status = 'watching';
      item.recurrences = item.observations = 0;
      return persist(state);
    }),
  };
}
