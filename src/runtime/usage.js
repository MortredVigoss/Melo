// Missing usage and missing prices stay unknown; token counts are never inferred from text.
export function normalizeUsage(raw) {
  if(!raw || typeof raw !== 'object') return null;
  let input=raw.input_tokens ?? raw.prompt_tokens;
  const output=raw.output_tokens ?? raw.completion_tokens;
  if ('cache_read_input_tokens' in raw || 'cache_creation_input_tokens' in raw) input += (raw.cache_read_input_tokens || 0) + (raw.cache_creation_input_tokens || 0);
  if(!Number.isFinite(input) || !Number.isFinite(output) || input<0 || output<0) return null;
  const usage = {input,output,cached:raw.input_tokens_details?.cached_tokens ?? raw.prompt_tokens_details?.cached_tokens ?? raw.cache_read_input_tokens ?? 0,cacheWrite:raw.input_tokens_details?.cache_write_tokens ?? raw.cache_creation_input_tokens ?? 0};
  return Object.values(usage).every(n=>Number.isFinite(n) && n>=0) && usage.input>=usage.cached+usage.cacheWrite ? usage : null;
}
// Receipt identity, not model, token count or prompt, distinguishes attempts.
// Old records had no ID. Keep them all as before.
export function uniqueModelReceipts(receipts = []) {
  const seen = new Set();
  const distinct = receipts.filter(receipt => {
    const id = receipt.attemptId;
    if (typeof id !== 'string' || !id) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return distinct.length === receipts.length ? receipts : distinct;
}

export function summarizeUsage(receipts=[], rates=null) {
  receipts = uniqueModelReceipts(receipts);
  const known=receipts.filter(r=>r.usage && !r.simulated), unknown=receipts.length-known.length;
  const total=known.reduce((s,r)=>({input:s.input+r.usage.input,output:s.output+r.usage.output,cached:s.cached+r.usage.cached,cacheWrite:s.cacheWrite+r.usage.cacheWrite}),{input:0,output:0,cached:0,cacheWrite:0});
  const validRate=value=>typeof value==='number' && Number.isFinite(value) && value>=0;
  let estimatedCost=null;
  if(receipts.length && !unknown && rates && ['input','output','cached','cacheWrite'].every(k=>validRate(rates[k])) && total.input>=total.cached+total.cacheWrite) estimatedCost=((total.input-total.cached-total.cacheWrite)*rates.input+total.output*rates.output+total.cached*rates.cached+total.cacheWrite*rates.cacheWrite)/1e6;
  return {...total,requests:receipts.length,unknown,estimatedCost,currency:'USD',pricingSource:estimatedCost===null ? null : '用户填写的每百万 token 单价'};
}

// Preserve each request's model price, including verifier or role model changes.
export function summarizePricedUsage(receipts = [], modelPricing = {}) {
  receipts = uniqueModelReceipts(receipts);
  const total = summarizeUsage(receipts);
  const prices = receipts.map(receipt => receipt.usageBilling
    ? {cost: receipt.simulated ? null : receipt.usageBilling.cost, currency:receipt.usageBilling.currency}
    : {cost:summarizeUsage([receipt],modelPricing?.[receipt.requestedModel]).estimatedCost,currency:'USD'});
  const currencies = new Set(prices.map(p=>p.currency));
  total.currency = currencies.size === 1 ? prices[0].currency : null;
  if (prices.length && currencies.size === 1 && total.currency && prices.every(p=>typeof p.cost === 'number' && Number.isFinite(p.cost) && p.cost >= 0)) {
    total.estimatedCost = prices.reduce((sum, p) => sum + p.cost, 0);
    total.pricingSource = '用户填写的单价';
  }
  return total;
}
