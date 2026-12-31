// Portable accounting rules. Hosts serialize transitions and persist before dispatch.
// No provider names, model lists, prices, credentials, IO, or clocks live here.
const finite = v => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const object = v => v && typeof v === 'object' && !Array.isArray(v);
const safeKey = v => typeof v === 'string' && v.length > 0 && v.length <= 200 && !['__proto__','constructor','prototype'].includes(v);
export function budgetPolicy(raw = {}) {
  if (!object(raw)) fail('BUDGET_CONFIG', 'Usage budget must be an object.');
  const currency = raw.currency || 'USD', timeZone = raw.timeZone || 'UTC';
  if (!/^[A-Z]{3}$/.test(currency)) fail('BUDGET_CONFIG', 'Use a three-letter currency code.');
  try { calendar(timeZone); } catch { fail('BUDGET_CONFIG', 'Invalid budget time zone.'); }
  const warning = raw.warning ?? 0.8;
  if (!finite(warning) || warning > 1) fail('BUDGET_CONFIG', 'Warning threshold must be between zero and one.');
  const limits = raw.limits || [];
  if (!Array.isArray(limits) || limits.length > 30) fail('BUDGET_CONFIG', 'Invalid budget limits.');
  const seen = new Set();
  for (const l of limits) {
    if (!object(l) || !['day','month','task'].includes(l.period) || !['cost','tokens','requests','seconds','images'].includes(l.metric) || !finite(l.max)) fail('BUDGET_CONFIG', 'Invalid budget limit.');
    const key = l.period + ':' + l.metric;
    if (seen.has(key)) fail('BUDGET_CONFIG', 'Duplicate budget limit.');
    seen.add(key);
  }
  const prices = raw.prices || {};
  if (!object(prices) || Object.keys(prices).length > 1000) fail('BUDGET_CONFIG', 'Invalid prices.');
  for (const [model, price] of Object.entries(prices)) {
    if (!safeKey(model) || !object(price) || !Array.isArray(price.meters) || !price.meters.length || price.meters.length > 30) fail('BUDGET_CONFIG', 'A model price needs billing meters.');
    if ((price.currency || currency) !== currency) fail('BUDGET_CONFIG', 'Prices and limits must use the same currency; convert explicitly.');
    const meters = new Set();
    for (const m of price.meters) {
      if (!object(m) || !safeKey(m.metric) || !finite(m.price) || !finite(m.per) || m.per === 0 || meters.has(m.metric)) fail('BUDGET_CONFIG', 'Invalid or duplicate billing meter.');
      meters.add(m.metric);
    }
  }
  const reserve = raw.reserve || {};
  if (!object(reserve) || Object.entries(reserve).some(([k,v]) => !safeKey(k) || !finite(v))) fail('BUDGET_CONFIG', 'Invalid per-request reservation.');
  return { version: 1, currency, timeZone, warning, limits: limits.map(l => ({ ...l })), prices: JSON.parse(JSON.stringify(prices)), reserve: { ...reserve }, scope: 'device' };
}
export function usageMeters(raw) {
  if (!object(raw)) return {};
  let input = raw.input_tokens ?? raw.prompt_tokens;
  const output = raw.output_tokens ?? raw.completion_tokens;
  const cached = raw.input_tokens_details?.cached_tokens ?? raw.prompt_tokens_details?.cached_tokens ?? raw.cache_read_input_tokens ?? raw.prompt_cache_hit_tokens ?? 0;
  const cacheWrite = raw.input_tokens_details?.cache_write_tokens ?? raw.cache_creation_input_tokens ?? 0;
  if ('cache_read_input_tokens' in raw || 'cache_creation_input_tokens' in raw) input += cached + cacheWrite;
  if (![input,output,cached,cacheWrite].every(finite) || input < cached + cacheWrite) return {};
  return { input: input - cached - cacheWrite, output, cached, cacheWrite, tokens: input + output };
}
export function meterCost(price, quantities) {
  if (!price?.meters?.length) return null;
  const tokenMeters=['input','output','cached','cacheWrite'];
  const priced=new Set(price.meters.map(m=>m.metric));
  // A partial token price must not quietly make another billed token class free.
  // Per-call/duration/image tariffs can deliberately cover the whole request.
  if (tokenMeters.some(m=>priced.has(m)) && tokenMeters.some(m=>!finite(quantities[m]) || quantities[m]>0 && !priced.has(m))) return null;
  let cost = 0;
  for (const m of price.meters) {
    if (!finite(quantities[m.metric])) return null;
    cost += quantities[m.metric] * m.price / m.per;
  }
  return Number.isFinite(cost) ? cost : null;
}
// Only immutable formatters are cached. A change of zone reclassifies all rows.
const calendars = new Map();
function calendar(timeZone) {
  if (!calendars.has(timeZone)) {
    const formatter = new Intl.DateTimeFormat('en', {timeZone, year:'numeric', month:'2-digit', day:'2-digit'});
    if (calendars.size >= 12) calendars.delete(calendars.keys().next().value);
    calendars.set(timeZone, formatter);
  }
  return calendars.get(timeZone);
}
export function usagePeriods(now, timeZone) {
  if (!Number.isFinite(now)) fail('BUDGET_LEDGER', 'Cannot determine usage period; invalid timestamp.');
  if (timeZone === 'UTC') {
    const day = new Date(now).toISOString().slice(0,10);
    return {day, month:day.slice(0,7)};
  }
  const fields = {};
  for (const part of calendar(timeZone).formatToParts(now)) fields[part.type] = part.value;
  const month = fields.year + '-' + fields.month;
  return {day:month + '-' + fields.day, month};
}
function amount(row, metric, currency) {
  if (metric === 'cost' && row.currency !== currency) return null;
  // A stream's last observed counters are a lower bound until a terminal receipt.
  if (row.usageIncomplete && (metric === 'cost' || metric === 'tokens')) return null;
  const pending = row.status === 'pending';
  const value = metric === 'cost' ? (pending ? row.reservedCost : row.cost)
    : (pending ? row.reserved : row.quantities)?.[metric];
  return finite(value) ? value : null;
}
function initialLimits(policy, priorLimits) {
  // Hosts can fold disjoint pages of the same snapshot under one policy and clock.
  if (priorLimits !== undefined && (!Array.isArray(priorLimits) || priorLimits.length !== policy.limits.length))
    fail('BUDGET_LEDGER','Incomplete usage totals; request stopped.');
  return policy.limits.map(limit => {
    const prior = priorLimits?.find(row => row?.metric === limit.metric && row?.period === limit.period);
    if (priorLimits && (!finite(prior?.used) || !Number.isSafeInteger(prior?.unknown) || prior.unknown < 0))
      fail('BUDGET_LEDGER','Invalid usage totals; request stopped.');
    return {...limit, used:prior?.used ?? 0, unknown:prior?.unknown ?? 0};
  });
}
function newTotals() {
  return {requests:0, estimatedCost:0, tokens:0, seconds:0, images:0, pending:0};
}
function addTotals(totals, row, currency) {
  totals.requests++;
  if (row.status === 'pending') totals.pending++;
  for (const metric of ['cost','tokens','seconds','images']) {
    const key = metric === 'cost' ? 'estimatedCost' : metric;
    if (totals[key] === null) continue;
    const value = amount(row, metric, currency);
    totals[key] = value === null ? null : totals[key] + value;
  }
}
// The admission path neither constructs a UI report nor visits history without a limit.
function aggregate(entries, p, {connection, task = '', now, priorLimits}, report) {
  const limits = initialLimits(p, priorLimits);
  if (!limits.length && !report) return {limits};
  const dates = report || limits.some(l => l.period !== 'task');
  const current = dates ? usagePeriods(now, p.timeZone) : null;
  const totals = report ? {day:newTotals(), month:newTotals()} : null;
  const corrections = [], rows = [];
  let unknown = 0;
  for (const row of entries) {
    if (row.connection !== connection) continue;
    if (!Number.isFinite(row.at)) fail('BUDGET_LEDGER','Invalid usage timestamp; request stopped.');
    // A calendar month in any supported zone is shorter than 33 days.
    const period = dates && Math.abs(now - row.at) <= 33 * 86400000 ? usagePeriods(row.at, p.timeZone) : null;
    const day = period && period.day === current.day, month = period && period.month === current.month;
    const missing = report ? new Set() : null;
    for (const limit of limits) {
      const matches = limit.period === 'task' ? row.task === task : limit.period === 'day' ? day : month;
      // The settings screen has no active task. It must still be able to repair task quotas.
      if (!matches && !(report && !task && limit.period === 'task')) continue;
      const value = amount(row, limit.metric, p.currency);
      if (value === null) missing?.add(limit.metric);
      if (!matches) continue;
      if (value === null) limit.unknown++;
      else limit.used += value;
    }
    if (!report) continue;
    if (day) addTotals(totals.day, row, p.currency);
    if (month) addTotals(totals.month, row, p.currency);
    rows.push(row);
    if (row.cost === null && row.status !== 'pending') unknown++;
    if (missing.size || row.status === 'pending' || row.usageIncomplete) {
      if (row.usageIncomplete) missing.add('tokens');
      corrections.push(correction(row, [...missing], true));
    }
  }
  for (const limit of limits) {
    limit.remaining = limit.unknown ? null : Math.max(0, limit.max - limit.used);
    limit.warning = limit.unknown > 0 || limit.used >= limit.max * p.warning;
  }
  if (!report) return {limits};
  const recent = rows.slice(-100).reverse();
  const blocked = new Set(corrections.map(r=>r.id));
  for (const row of recent) {
    if (row.cost === null && !blocked.has(row.id)) corrections.push(correction(row, ['cost'], false));
  }
  return {totals, currency:p.currency, timeZone:p.timeZone, scope:'device', limits,
    requests:rows.length, unknown, recent, corrections};
}
function correction({id, model, at, status, cost}, missing, blocked) {
  return {id, model, at, status, cost, missing, blocked};
}
export function budgetSummary(state = {}, policy = {}, input = {}) {
  return aggregate(state.entries || [], budgetPolicy(policy), input, true);
}
export function usageBudget(input) {
  const policy = budgetPolicy(input.policy || {}), state = input.state || { version: 1, entries: [] };
  if (state.version !== 1 || !Array.isArray(state.entries)) fail('BUDGET_LEDGER', 'Usage ledger is invalid; no request was sent.');
  if (input.action === 'policy') return policy;
  if (input.action === 'meters') return usageMeters(input.usage);
  if (input.action === 'summary' || input.action === 'limits') return aggregate(state.entries, policy, input, input.action === 'summary');
  const entries = state.entries.slice();
  if (input.action === 'reserve') {
    if (!safeKey(input.id) || !safeKey(input.connection) || !Number.isFinite(input.now)) fail('BUDGET_REQUEST', 'Invalid usage request identity.');
    if (entries.some(e=>e.id === input.id)) fail('BUDGET_DUPLICATE', 'Request is already in the usage ledger.');
    const reserved = { ...policy.reserve, ...input.reserve, requests: 1 };
    if (Object.values(reserved).some(v=>!finite(v))) fail('BUDGET_REQUEST', 'Invalid reservation quantities.');
    if (finite(reserved.input) && finite(reserved.output)) reserved.tokens ??= reserved.input + reserved.output + (reserved.cached || 0) + (reserved.cacheWrite || 0);
    const price = policy.prices[input.model] || policy.prices['*'] || null;
    const reservedCost = meterCost(price, reserved);
    if (policy.limits.some(l => l.max === 0)) fail('BUDGET_EXCEEDED', 'A zero budget stops new requests. Increase or remove that limit to continue.');
    const summary = aggregate(state.entries, policy, input, false);
    for (const limit of summary.limits) {
      const wanted = limit.metric === 'cost' ? reservedCost : reserved[limit.metric];
      if (limit.unknown || wanted == null) fail('BUDGET_UNKNOWN', `Cannot verify ${limit.period} ${limit.metric} budget. Add pricing/reservation or reconcile unknown usage before continuing.`);
      if (limit.used + wanted > limit.max + 1e-9) fail('BUDGET_EXCEEDED', `${limit.period} ${limit.metric} budget reached. Progress is retained; increase the connection budget or wait for the next period.`);
    }
    entries.push({ id: input.id, connection: input.connection, task: input.task || input.id, model: input.model || '', at: input.now, status:'pending', currency:policy.currency, price: price ? JSON.parse(JSON.stringify(price)) : null, reserved, reservedCost, quantities: {}, cost:null });
  } else if (input.action === 'release') {
    // Only the host can prove that admission ended before enqueue. Once a
    // transport has owned the request, cancellation and failure still settle.
    const index = entries.findIndex(e=>e.id===input.id && e.connection===input.connection);
    if (input.dispatched !== false || index < 0 || entries[index].status !== 'pending')
      fail('BUDGET_REQUEST', 'Cannot release a submitted or unverified reservation.');
    entries.splice(index,1);
  } else if (input.action === 'reconcile') {
    const index = entries.findIndex(e=>e.id===input.id && e.connection===input.connection);
    if (index < 0 || input.confirmed !== true) fail('BUDGET_RECONCILE', 'Select a recorded request and confirm the correction.');
    if (!object(input.quantities) || Object.values(input.quantities).some(v=>!finite(v)) || !finite(input.cost)) fail('BUDGET_RECONCILE','Enter confirmed quantities and cost.');
    const row = entries[index] = {...entries[index]};
    const quantities = {...(row.usageIncomplete ? {} : row.quantities), ...input.quantities, requests:1};
    for (const {metric} of policy.limits) {
      if (metric === 'cost' || metric === 'requests') continue;
      if (!finite(quantities[metric])) fail('BUDGET_RECONCILE', 'Confirm the missing usage metric: ' + metric);
    }
    row.original ||= {status:row.status,quantities:row.quantities,cost:row.cost,currency:row.currency,...(row.usageIncomplete ? {usageIncomplete:true} : {})};
    delete row.usageIncomplete;
    row.status='reconciled';row.quantities=quantities;row.cost=input.cost;row.currency=policy.currency;row.reconciledAt=input.now;row.source='manual';
  } else if (input.action === 'settle') {
    const index = entries.findIndex(e=>e.id === input.id);
    if (index < 0) fail('BUDGET_REQUEST', 'Unknown usage reservation.');
    const row = entries[index] = {...entries[index]};
    if (row.status !== 'pending') return state; // Idempotent completion, never double charge.
    const quantities = { ...input.quantities, requests: 1 };
    if (Object.values(quantities).some(v=>!finite(v))) fail('BUDGET_REQUEST', 'Invalid usage quantities.');
    row.status = ['completed','failed','cancelled'].includes(input.status) ? input.status : 'failed';
    row.quantities = quantities;
    if (input.usageIncomplete === true) row.usageIncomplete = true;
    // Counted from an estimate of the host, because the provider reported nothing.
    if (input.estimated === true) row.estimated = true;
    row.cost = row.usageIncomplete ? null : meterCost(row.price, quantities);
    row.finishedAt = input.now;
  } else fail('BUDGET_ACTION', 'Unknown usage budget action.');
  return { version:1, entries };
}
