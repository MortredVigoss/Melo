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
  try { new Intl.DateTimeFormat('en', { timeZone }).format(0); } catch { fail('BUDGET_CONFIG', 'Invalid budget time zone.'); }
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
function periods(now, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en', { timeZone, year:'numeric', month:'2-digit', day:'2-digit' }).formatToParts(new Date(now)).map(p=>[p.type,p.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, month: `${parts.year}-${parts.month}` };
}
function amount(row, metric) {
  if (metric === 'cost') return row.status === 'pending' ? row.reservedCost : row.cost;
  return (row.status === 'pending' ? row.reserved : row.quantities)?.[metric] ?? null;
}
export function budgetSummary(state = {}, policy = {}, { connection, task = '', now } = {}) {
  const p = budgetPolicy(policy), current = periods(now, p.timeZone);
  const rows = (state.entries || []).filter(e => e.connection === connection);
  const limits = p.limits.map(limit => {
    const selected = rows.filter(e => limit.period === 'task' ? e.task === task : periods(e.at, p.timeZone)[limit.period] === current[limit.period]);
    let used = 0, unknown = 0;
    for (const row of selected) {
      const value = amount(row, limit.metric);
      // An unpriced request blocks spend admission even if another request has a price.
      if (value === null || limit.metric === 'cost' && row.currency !== p.currency) unknown++;
      else used += value;
    }
    return { ...limit, used, unknown, remaining: unknown ? null : Math.max(0, limit.max - used), warning: unknown > 0 || used >= limit.max * p.warning };
  });
  const recent = rows.slice(-100).reverse();
  const totals = Object.fromEntries(['day','month'].map(period=>{
    const selected=rows.filter(e=>periods(e.at,p.timeZone)[period]===current[period]);
    const sum=metric=>selected.some(e=>amount(e,metric)===null || metric==='cost' && e.currency!==p.currency)?null:selected.reduce((n,e)=>n+amount(e,metric),0);
    return [period,{requests:selected.length,estimatedCost:sum('cost'),tokens:sum('tokens'),seconds:sum('seconds'),images:sum('images'),pending:selected.filter(e=>e.status==='pending').length}];
  }));
  return {totals, currency: p.currency, timeZone: p.timeZone, scope: 'device', limits, requests: rows.length, unknown: rows.filter(e=>e.cost === null && e.status !== 'pending').length, recent };
}
export function usageBudget(input) {
  const policy = budgetPolicy(input.policy || {}), state = input.state || { version: 1, entries: [] };
  if (state.version !== 1 || !Array.isArray(state.entries)) fail('BUDGET_LEDGER', 'Usage ledger is invalid; no request was sent.');
  if (input.action === 'policy') return policy;
  if (input.action === 'meters') return usageMeters(input.usage);
  if (input.action === 'summary') return budgetSummary(state, policy, input);
  const entries = state.entries.map(e=>({ ...e }));
  if (input.action === 'reserve') {
    if (!safeKey(input.id) || !safeKey(input.connection) || !Number.isFinite(input.now)) fail('BUDGET_REQUEST', 'Invalid usage request identity.');
    if (entries.some(e=>e.id === input.id)) fail('BUDGET_DUPLICATE', 'Request is already in the usage ledger.');
    const reserved = { ...policy.reserve, ...input.reserve, requests: 1 };
    if (Object.values(reserved).some(v=>!finite(v))) fail('BUDGET_REQUEST', 'Invalid reservation quantities.');
    if (finite(reserved.input) && finite(reserved.output)) reserved.tokens ??= reserved.input + reserved.output + (reserved.cached || 0) + (reserved.cacheWrite || 0);
    const price = policy.prices[input.model] || policy.prices['*'] || null;
    const reservedCost = meterCost(price, reserved);
    const summary = budgetSummary(state, policy, input);
    for (const limit of summary.limits) {
      const wanted = limit.metric === 'cost' ? reservedCost : reserved[limit.metric];
      if (limit.unknown || wanted == null) fail('BUDGET_UNKNOWN', `Cannot verify ${limit.period} ${limit.metric} budget. Add pricing/reservation or reconcile unknown usage before continuing.`);
      if (limit.used + wanted > limit.max + 1e-9) fail('BUDGET_EXCEEDED', `${limit.period} ${limit.metric} budget reached. Progress is retained; increase the connection budget or wait for the next period.`);
    }
    entries.push({ id: input.id, connection: input.connection, task: input.task || input.id, model: input.model || '', at: input.now, status:'pending', currency:policy.currency, price: price ? JSON.parse(JSON.stringify(price)) : null, reserved, reservedCost, quantities: {}, cost:null });
  } else if (input.action === 'reconcile') {
    const row=entries.find(e=>e.id===input.id && e.connection===input.connection);
    if (!row || input.confirmed !== true) fail('BUDGET_RECONCILE', 'Select a recorded request and confirm the correction.');
    if (!object(input.quantities) || Object.values(input.quantities).some(v=>!finite(v)) || !finite(input.cost)) fail('BUDGET_RECONCILE','Enter confirmed quantities and cost.');
    row.original ||= {status:row.status,quantities:row.quantities,cost:row.cost,currency:row.currency};
    row.status='reconciled';row.quantities={...input.quantities,requests:1};row.cost=input.cost;row.currency=policy.currency;row.reconciledAt=input.now;row.source='manual';
  } else if (input.action === 'settle') {
    const row = entries.find(e=>e.id === input.id);
    if (!row) fail('BUDGET_REQUEST', 'Unknown usage reservation.');
    if (row.status !== 'pending') return state; // Idempotent completion, never double charge.
    const quantities = { ...input.quantities, requests: 1 };
    if (Object.values(quantities).some(v=>!finite(v))) fail('BUDGET_REQUEST', 'Invalid usage quantities.');
    row.status = ['completed','failed','cancelled'].includes(input.status) ? input.status : 'failed';
    row.quantities = quantities; row.cost = meterCost(row.price, quantities); row.finishedAt = input.now;
  } else fail('BUDGET_ACTION', 'Unknown usage budget action.');
  return { version:1, entries };
}
