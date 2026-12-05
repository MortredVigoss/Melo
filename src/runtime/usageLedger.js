import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { resolveRuntimePaths } from './paths.js';
import { currentRequestContext, requestEnvironment } from './requestScope.js';
import { budgetPolicy, budgetSummary, usageBudget, usageMeters } from '../../shared/agent/usageBudget.js';

const activeReservations = new Set();
function read(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw Object.assign(new Error('Cannot read usage configuration/ledger; request stopped.'), { code:'BUDGET_LEDGER', cause:e }); }
}
export function readUsageLedger(home) { return read(join(home, 'usage-ledger.json'), { version:1, entries:[] }); }
// No await between read/transition/atomic replacement. One backend owns a home.
export function updateUsageLedger(home, transition) {
  const next = transition(readUsageLedger(home));
  mkdirSync(home, { recursive:true });
  const path = join(home, 'usage-ledger.json'), temp = path + '.' + randomUUID() + '.tmp';
  writeFileSync(temp, JSON.stringify(next), { mode:0o600 }); renameSync(temp, path);
  return next;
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
export function beginUsage(options, { now = Date.now(), reserve = {} } = {}) {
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
  updateUsageLedger(paths.home, state=>usageBudget({ action:'reserve', state, policy, id, task, connection:connection.id, model:options.model, now, reserve }));
  activeReservations.add(id);
  let settled = false;
  return {
    id, connectionId:connection.id,
    settle(raw, status = 'completed', quantities = {}) {
      if (settled) return;
      try {
        const next=updateUsageLedger(paths.home, state=>usageBudget({ action:'settle', state, policy, id, now:Date.now(), status, quantities:{ ...usageMeters(raw), ...quantities } }));
        settled = true; return next.entries.find(row=>row.id===id);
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
  let ledger;
  try {ledger=readUsageLedger(home);} catch {return profiles.map(p=>({connection:p.id,name:p.name,period:'day',metric:'cost',unknown:1,unavailable:true,day:new Date(now).toISOString().slice(0,10)}));}
  return profiles.flatMap(p=>{const s=budgetSummary(ledger,p.usageBudget,{connection:p.id,now});return s.limits.filter(l=>l.warning && l.period!=='task').map(l=>({connection:p.id,name:p.name,period:l.period,metric:l.metric,max:l.max,used:l.used,unknown:l.unknown,day:new Intl.DateTimeFormat('en-CA',{timeZone:s.timeZone}).format(now)}));});
}
