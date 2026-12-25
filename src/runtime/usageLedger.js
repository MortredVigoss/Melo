import { readFileSync, writeFileSync, renameSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { resolveRuntimePaths } from './paths.js';
import { currentRequestContext, requestEnvironment } from './requestScope.js';
import { budgetPolicy, usageBudget, usageMeters, usagePeriods } from '../../shared/agent/usageBudget.js';

const activeReservations = new Set();
function read(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw Object.assign(new Error('Cannot read usage configuration/ledger; request stopped.'), { code:'BUDGET_LEDGER', cause:e }); }
}
export function readUsageLedger(home) { return read(join(home, 'usage-ledger.json'), { version:1, entries:[] }); }
// Single-owner backend. Reuse only an exact byte-for-byte snapshot of the same
// ledger. A restart, home switch, reconciliation or external change rebuilds it.
// One hot ledger and a bounded set of aggregate keys, never a second durable truth.
let snapshot;
// Reserve only appends and settlement can only replace a pending row. Reuse
// the serialized part before the first pending row, including any audit data.
// Offsets are JS string lengths in our own canonical JSON, never file sizes.
// A cold/external snapshot has no offsets and is fully re-encoded on first use.
function encodeTransition(current, state) {
  const { entries } = state;
  const start = current.encodedRows ?? 0;
  const head = start ? current.raw.slice(0, current.encodedEnd) : '{"version":1,"entries":[';
  let end = start;
  while (end < entries.length && entries[end].status !== 'pending') end++;
  const encode = (from, to) => from === to ? ''
    : (from ? ',' : '') + JSON.stringify(entries.slice(from, to)).slice(1, -1);
  const settled = head + encode(start, end);
  return {
    raw: settled + encode(end, entries.length) + ']}',
    encodedRows: end,
    encodedEnd: settled.length,
  };
}
function store(home, raw) {
  mkdirSync(home, {recursive:true});
  const path = join(home, 'usage-ledger.json'), temp = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, raw, {mode:0o600});
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, {force:true});
    throw Object.assign(new Error('Cannot persist usage ledger; request stopped.'), {code:'BUDGET_LEDGER',cause:error});
  }
}
export function updateUsageLedger(home, transition) {
  const next = transition(readUsageLedger(home));
  store(home, JSON.stringify(next));
  snapshot = undefined;
  return next;
}
function loadSnapshot(home) {
  let raw;
  try {
    raw = readFileSync(join(home,'usage-ledger.json'), 'utf8');
    if (snapshot?.home === home && snapshot.raw === raw) return snapshot;
    const state = JSON.parse(raw);
    if (state?.version !== 1 || !Array.isArray(state.entries)) throw new Error('Invalid ledger structure.');
    return {home, raw, state, prefixes:new Map()};
  } catch (error) {
    if (error.code === 'ENOENT') return {home, state:{version:1,entries:[]}, prefixes:new Map()};
    throw Object.assign(new Error('Cannot read usage ledger; request stopped.'), {code:'BUDGET_LEDGER',cause:error});
  }
}
function admit({state, prefixes}, input) {
  const {policy, task, connection, now} = input;
  if (!policy.limits.length) return usageBudget({...input, state});
  const key = JSON.stringify([connection, policy.currency, policy.timeZone, usagePeriods(now,policy.timeZone).day,
    policy.limits, policy.limits.some(l=>l.period==='task') ? task : null]);
  const previous = prefixes.get(key);
  // Only fold the immutable settled prefix. Every in-flight reservation stays in
  // the live tail until it settles. Concurrent siblings can never use stale totals.
  const start = previous?.length ?? 0;
  let end = start;
  while (end < state.entries.length && state.entries[end].status !== 'pending') end++;
  let priorLimits = previous?.limits;
  if (end > start) {
    priorLimits = usageBudget({...input, action:'limits', priorLimits,
      state:{version:1, entries:state.entries.slice(start,end)}}).limits;
    if (prefixes.size >= 12 && !previous) prefixes.delete(prefixes.keys().next().value);
    prefixes.set(key, {length:end, limits:priorLimits});
  }
  if (!end) return usageBudget({...input, state});
  const tail = {version:1, entries:state.entries.slice(end)};
  const added = usageBudget({...input, state:tail, priorLimits}).entries.at(-1);
  if (state.entries.some(row=>row.id===added.id))
    throw Object.assign(new Error('Request is already in the usage ledger.'), {code:'BUDGET_DUPLICATE'});
  return {version:1, entries:state.entries.concat(added)};
}
function transitionUsage(home, input) {
  const current = loadSnapshot(home);
  const state = input.action === 'reserve' ? admit(current, input) : usageBudget({...input,state:current.state});
  const encoded = encodeTransition(current, state);
  store(home, encoded.raw);
  // Publish offsets only after the corresponding file has been atomically replaced.
  snapshot = {home, state, prefixes:current.prefixes, ...encoded};
  // No mutable reference to the snapshot escapes the transaction.
  if (input.action === 'settle') return structuredClone(state.entries.find(row=>row.id===input.id));
}
const base = v => String(v || '').replace(/\/(?:chat\/completions|messages|responses|images\/(?:generations|edits)|audio\/(?:speech|transcriptions))\/?$/, '').replace(/\/+$/, '');
export function resolveUsageConnection(config, options) {
  const candidates = Object.values(config.llmProfiles || {}).filter(p=>(base(p.baseUrl) === base(options.baseUrl) || base(options.baseUrl).startsWith(base(p.baseUrl) + '/')) && p.apiKey === options.apiKey);
  const intended = options.connectionId || options.id || (options.llmProfiles?.[options.activeLlmProfileId]?.apiKey === options.apiKey ? options.activeLlmProfileId : null);
  const wasBudgeted = Boolean(options.usageBudget?.limits?.length || options.llmProfiles?.[intended]?.usageBudget?.limits?.length);
  if (intended && ((config.llmProfiles?.[intended] && !candidates.some(p=>p.id === intended)) || (!config.llmProfiles?.[intended] && wasBudgeted))) throw Object.assign(new Error('API connection changed. Reload it before sending another request.'), {code:'BUDGET_CONNECTION'});
  const exact = candidates.find(p=>p.id === (options.connectionId || options.id || options.activeLlmProfileId));
  // Duplicate credentials must share the most restrictive policy, not silently pick a convenient cap.
  if (!exact && candidates.length > 1 && candidates.some(p=>p.usageBudget?.limits?.length)) throw Object.assign(new Error('Select an explicit connection for this budgeted API request.'),{code:'BUDGET_CONNECTION'});
  return exact || candidates[0] || { id:'api-' + createHash('sha256').update(base(options.baseUrl) + '\0' + (options.apiKey || '')).digest('hex').slice(0,24) };
}
// `estimate` holds that much for the request and counts it when the provider reports no usage,
// for a request whose cost would otherwise stay unknown and stop the connection.
export function beginUsage(options, { now = Date.now(), estimate = null, reserve = estimate || {} } = {}) {
  const context = currentRequestContext(), paths = context?.paths || resolveRuntimePaths();
  const simulated = Boolean(requestEnvironment().MELO_MOCK_RESPONSE);
  if (simulated || options.authMode === 'codex' || options.authMode === 'local' || !options.apiKey) return null;
  options.signal?.throwIfAborted();
  const config = read(paths.configPath, {}), connection = resolveUsageConnection(config, options);
  let policy = budgetPolicy(connection.usageBudget || {});
  // Preserve existing explicit model rates until a connection supplies its own price.
  const legacy = config.modelPricing?.[options.model];
  if (!policy.prices[options.model] && !policy.prices['*'] && policy.currency==='USD' && legacy && ['input','output','cached','cacheWrite'].every(k=>Number.isFinite(legacy[k]) && legacy[k]>=0)) {
    policy=budgetPolicy({...policy,prices:{...policy.prices,[options.model]:{meters:['input','output','cached','cacheWrite'].map(metric=>({metric,price:legacy[metric],per:1e6}))}}});
  }
  const id = randomUUID(), task = context?.runId || id;
  transitionUsage(paths.home, {action:'reserve', policy, id, task, connection:connection.id, model:options.model, now, reserve});
  activeReservations.add(id);
  let settled = false;
  return {
    id, connectionId:connection.id,
    settle(raw, status = 'completed', quantities = {}, usageIncomplete = false) {
      if (settled) return;
      const estimated = Boolean(estimate) && (usageIncomplete || !Object.keys(usageMeters(raw)).length);
      try {
        const receipt = transitionUsage(paths.home, {action:'settle', policy, id, now:Date.now(), status, usageIncomplete:usageIncomplete && !estimated, estimated, quantities:{ ...(estimated ? estimate : usageMeters(raw)), ...quantities }});
        settled = true; return receipt;
      } catch (error) {
        // A failed settlement leaves the durable reservation unresolved. Preserve the
        // original transport cancellation/error; never release its held allowance.
        if (status === 'completed') throw error;
        process.emitWarning('Usage settlement failed; the reservation remains pending.', {code:'BUDGET_LEDGER'});
        return null;
      } finally { activeReservations.delete(id); }
    },
  };
}

export function reconcileUsage(home, {id, connection, policy, cost, quantities, confirmed}) {
  if(activeReservations.has(id))throw new Error('This request is still active. Stop it before reconciling usage.');
  return updateUsageLedger(home,state=>usageBudget({action:'reconcile',state,policy,id,connection,cost,quantities,confirmed,now:Date.now()}));
}

export function connectionUsageWarnings(config, home, now = Date.now()) {
  const profiles=Object.values(config.llmProfiles||{}).filter(p=>p.usageBudget?.limits?.length);
  if(!profiles.length)return [];
  try {
    const {state} = loadSnapshot(home);
    return profiles.flatMap(p=>{
      const {limits} = usageBudget({action:'limits',state,policy:p.usageBudget,connection:p.id,now});
      return limits.filter(l=>l.warning && l.period!=='task').map(l=>({
        connection:p.id,name:p.name,period:l.period,metric:l.metric,max:l.max,used:l.used,unknown:l.unknown,
        day:usagePeriods(now,p.usageBudget.timeZone || 'UTC').day,
      }));
    });
  } catch {
    return profiles.map(p=>({connection:p.id,name:p.name,period:'day',metric:'cost',unknown:1,unavailable:true,day:new Date(now).toISOString().slice(0,10)}));
  }
}
