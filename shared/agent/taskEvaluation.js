import { AGENT_LOOP_CONTRACT } from './loopContract.js';
// Versioned, portable policy. Hosts supply observations and resource use; model
// proposals never become execution evidence, permissions or extra budget.
export const TASK_EVALUATION_POLICY = Object.freeze({
  version: 1, maxCandidates: 200, maxUpdates: 64, maxInvalidUpdates: 3, maxFields: 16,
  primaryCount: 3, alternatives: 5, primaryScore: 75, alternativeScore: 60, evidenceScore: 20,
  checkpoint: { milliseconds: 180000, calls: 20 },
  // Optional members retain their existing bounded allowance. A direct lead
  // uses the normal turn limits; enabling delegation does not grant extra budget.
  member: { initialRounds: 6, increment: 2, maxRounds: 12, calls: 16, roundMilliseconds: 90000, deliveryReserveMs: AGENT_LOOP_CONTRACT.delivery.deadlineMs,
    inputTokens: 120000, leadInputReserve: 60000, minimumInput: 20000, parallel: 3 },
  // Without a count in the user's words the quick target applies (2026-11-07
  // review P1-1): three eligible entities answer the question, five at most.
  // An Agent may ask for standard or deep in its settings.
  defaultMode: 'quick',
  modes: { quick: { minimum: 3, maximum: 5, initial: 8 }, standard: { minimum: 5, maximum: 10, initial: 12 }, deep: { minimum: 8, maximum: 15, initial: 20 } },
  batch: { additional: 5, explicitAdditional: 10, minimumInspected: 5, lowYield: 0.2, consecutive: 2 },
  fields: { events: ['name','startsAt','place','participation'], products: ['name','model','region','price','currency','availability'], other: ['name'] },
});
export const TASK_PROGRESS_NAME = 'task_progress';
// A member's wall-clock slice follows its round allowance: one round may hold a
// full tool timeout (60 s) plus a model round trip, so a single slow tool no
// longer ends the member (2026-11-05 review C3). The delivery reserve is extra.
export function memberDeadlineMs(rounds) {
  const p = TASK_EVALUATION_POLICY.member;
  const count = Number.isInteger(rounds) && rounds > 0 ? Math.min(rounds, p.maxRounds) : p.initialRounds;
  return count * p.roundMilliseconds + p.deliveryReserveMs;
}
const str = (v, max = 600) => typeof v === 'string' ? v.trim().slice(0, max) : '';
const list = v => Array.isArray(v) ? v : [];
// Spacing and punctuation never tell two names apart, with one exception: a plus or hash that ends a word is
// part of the name ("Galaxy S24+", "C++", "C#"). Dropping it merged a model with its plus variant into one
// ledger entity, and each then filled the other's missing fields. A sign inside a value ("19:30+11:00",
// "UTC+8") is punctuation as before.
const normalize = v => String(v ?? '').normalize('NFKC').toLowerCase()
  .replace(/([\p{L}\p{N}])([+#]+)(?=$|[\s\p{P}])/gu, (match, before, marks) => before + marks.replace(/\+/g, '\u0001').replace(/#/g, '\u0002'))
  .replace(/[\s\p{P}\p{S}]+/gu, '').replace(/\u0001/g, '+').replace(/\u0002/g, '#');
const fail = message => { throw new Error(message); };
const integer = (v, low, high) => Number.isInteger(v) && v >= low && v <= high;
const ruleOps = ['eq','includes','gte','lte','after','before'];
const readObservation = row => row && row.ok === true && row.executed === true && row.type !== 'handoff' &&
  !['snippet','unread','unknown','provider','unavailable','blocked','metadata'].includes(row.reading) &&
  !['web_search','native_web_search'].includes(row.name) && str(row.text || row.output, 200000);

// A page that the search of the connection opened was read by the Agent as well, only its text is not here.
const consulted = row => readObservation(row) || row?.ok === true && row.executed === true && row.opened === true;

// The host can present the contract first and expand batch guidance when
// evaluation begins. The full definition remains available to every host.
export const TASK_PROGRESS_START = `Keep count in a long search: use it only when the user names how many items to find, or asks for a broad survey or comparison of many. For a short list, a recommendation, a fact, a calculation or an action just answer. Call alone. First action=contract; later batch after real reads, never count search hits or specialist prose. data is JSON: contract {category:events|products|other,unit,mode:quick|standard|deep,explicitCount?:{value,quote},requiredFields?:[],constraints?:[{field,op:eq|includes|gte|lte|after|before,value,quote}],coverage?:[]}. Quotes must be exact user text; explicit counts/constraints cannot be lowered. Without an explicit count the target is soft: stop when the host says ready_for_review; a cited adjustment lowers it, and two batches with new reads but no new eligible entity end the search. In the same turn you may add missed requirements, keeping every recorded condition and any explicit quantity unchanged. Include every user condition; resolve relative dates/timezone with authorized context. Events require participation, actual local date/place; products require model/region/price/currency/availability.`;
export const TASK_PROGRESS_DEFINITION = Object.freeze({ name: TASK_PROGRESS_NAME,
  description: `${TASK_PROGRESS_START} batch {items:[{fields:{name:{value,evidence:[{id,quote}]},...},match:0..40,diversity:0..10,reason,tags:[],conflicts:[],excludeReason?}],gaps:[],adjustment?:{reason,evidence:[{id,quote}]}}. Prefer one item.evidence=[{id,quote}] for the page that supports its fields; fields can then be primitive values. Otherwise use per-field {value,evidence}. id is the evidence ID or the address of a page you read in this turn; quote is a short note of what it says. coverage contains optional short category tags derived from the request, never full instructions; every coverage tag must appear in candidate.tags when fulfilled. Use ISO dates and numeric prices, which the host compares; an entity that does not fit in any other way gets your excludeReason. Same event/model is one entity, even across URLs: list a repeat again with the new site's evidence; the host keeps the first verified source (normally top-ranked), lets later sites fill only missing fields, and counts repeats as reads that added nothing. Host returns counts, score reasons, missing fields, next batch and stop advice. Score cannot override hard conditions. At final delivery, present 3 primary options with reasons and 2–5 eligible title/link alternatives unless the user asks otherwise. Explicit counts are mandatory; insufficient results must be partial.`,
  parameters: { type: 'object', properties: { action: { type: 'string', enum: ['contract','batch','status'] }, data: { type: 'string', description: 'JSON object for the selected action; {} for status.' } }, required: ['action','data'], additionalProperties: false },
});

function contractFor(raw, goal, revision) {
  const p = TASK_EVALUATION_POLICY;
  if (!raw || !Object.hasOwn(p.fields, raw.category)) fail('Specify category events, products or other.');
  const mode = Object.hasOwn(p.modes, raw.mode) ? raw.mode : p.defaultMode;
  const explicit = raw.explicitCount;
  if (explicit && /\d/.test(str(explicit.quote)) && !str(explicit.quote).match(/\d+/g)?.includes(String(explicit.value))) fail('Explicit quantity differs from the quoted number.');
  if (explicit && (!integer(explicit.value, 1, p.maxCandidates) || !str(explicit.quote) || !goal.includes(explicit.quote))) fail('Explicit quantity needs the original user quote and a supported count. Never invent a user requirement.');
  const constraints = list(raw.constraints).map(rule => {
    if (!rule || !str(rule.field, 60) || !ruleOps.includes(rule.op) || !str(rule.quote) || !goal.includes(rule.quote) || !['string','number'].includes(typeof rule.value)) fail('Each hard constraint needs field/operator/value and an exact user quote.');
    return { field: str(rule.field, 60), op: rule.op, value: typeof rule.value === 'number' ? rule.value : str(rule.value), quote: str(rule.quote) };
  });
  if (constraints.length > p.maxFields) fail('Too many constraints; split this task without dropping requirements.');
  if (list(raw.coverage).some(tag => !str(tag) || String(tag).length > 32)) fail('coverage must contain short category tags (at most 32 characters), not full requirements. Put hard requirements in constraints.');
  const requiredFields = [...new Set([...p.fields[raw.category], ...list(raw.requiredFields).map(x => str(x,60)), ...constraints.map(r => r.field)])].filter(Boolean);
  if (requiredFields.length > p.maxFields) fail('Too many required fields.');
  return { version: p.version, revision, category: raw.category, unit: str(raw.unit,120) || raw.category, mode,
    explicitCount: explicit ? { value: explicit.value, quote: str(explicit.quote) } : null, constraints, requiredFields,
    coverage: [...new Set(list(raw.coverage).map(x => str(x,120)).filter(Boolean))].slice(0,12),
    target: explicit ? { minimum: explicit.value, maximum: explicit.value, initial: Math.min(p.maxCandidates, Math.ceil(explicit.value * 1.5)) } : { ...p.modes[mode] } };
}

// The page a citation means: by the id of its record, or by its address, of which several parts may be read.
// What the host can say is that the Agent read this page in this turn. Whether the page supports the value is
// for the Agent that read it: comparing its quote with the page letter by letter counted three events it had
// read as zero verified, and it filled in the same ledger three times (2026-12-26).
function citedRow(ids, observations) {
  for (const id of ids.filter(Boolean)) {
    const named = observations.find(o => o.id === id), address = named ? '' : pageUrl(id);
    const rows = named ? [named.source ? observations.find(o => o.id === named.source) : named] : address ? observations.filter(o => pageUrl(o.url) === address) : [];
    const row = rows.find(consulted);
    if (row || named) return row;
  }
}
function cited(field, observations, address) {
  if (!field || !['string','number','boolean'].includes(typeof field.value) || !String(field.value).trim() || String(field.value).length > 600) return null;
  const evidence = list(field.evidence).slice(0,2).map(ref => {
    const row = citedRow([ref?.id, ref?.url, address], observations);
    return row && { id: row.id, quote: str(ref?.quote,400), ...(row.url ? { url: row.url } : {}) };
  }).filter(Boolean);
  return { value: field.value, evidence, verified: evidence.length > 0 };
}
// Comparisons have three outcomes. A cited string is evidence that a
// page was read, not proof that a hard numeric condition was satisfied.
const unitAliases = new Map([['A$','AUD'],['AU$','AUD'],['US$','USD'],['C$','CAD'],
  ['CA$','CAD'],['NZ$','NZD'],['€','EUR'],['£','GBP'],['澳元','AUD'],['美元','USD'],['欧元','EUR']]);
function quantity(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? {number:value,unit:''} : null;
  if (typeof value !== 'string') return null;
  // Match a whole amount. Do not turn ranges, dates, surcharges or a
  // second number into the first amount, or convert currencies silently.
  const match = /^([A-Za-z]{0,3}\$|[€£¥]|[A-Z]{3})?\s*([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*([\p{L}%°]+)?$/u.exec(value.trim());
  if (!match || (match[1] && match[3])) return null;
  const number = Number(match[2].replaceAll(',','')), label = match[1] || match[3] || '';
  if (!Number.isFinite(number) || Math.abs(number) > Number.MAX_SAFE_INTEGER) return null;
  return {number,unit:unitAliases.get(label) || label};
}
// A quote may contain just the amount. Look for an explicit, adjacent
// unit in the original goal before comparing a labelled value.
function boundUnit(bound, quote, goal) {
  const token = /(?:[A-Za-z]{0,3}[$]|[€£¥]|[A-Z]{3})?\s*[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:\s*(?:[A-Z]{3}\b|澳元|美元|欧元|%))?/gu;
  const direct = quantity(quote);
  const units = new Set([bound.unit]);
  if (direct?.number === bound.number) units.add(direct.unit);
  for (const part of String(goal).matchAll(token)) {
    const parsed = quantity(part[0]);
    if (parsed?.number === bound.number) units.add(parsed.unit);
  }
  units.delete('');
  return units.size > 1 ? null : [...units][0] || '';
}
function compareConstraint(actual, rule, goal) {
  if (rule.op === 'includes') return 'semantic';
  let a = actual, b = rule.value;
  const date = v => typeof v === 'string' && /^\d{4}-\d\d-\d\d(?:$|T)/u.test(v) && Number.isFinite(Date.parse(v));
  if (date(b)) {
    if (!date(a)) return 'unknown';
    // A date without a time is that day, wherever the user is.
    [a,b] = [a,b].every(x=>x.includes('T')) ? [Date.parse(a),Date.parse(b)] : [a.slice(0,10),b.slice(0,10)];
  } else {
    const bound = quantity(b), value = quantity(a);
    if (!bound) return rule.op === 'eq' && !value && !/\d/u.test(String(b)) ? 'semantic' : 'unknown';
    if (!value) return 'unknown';
    const unit = boundUnit(bound,rule.quote,goal);
    if (unit === null) return 'unknown';
    if (value.unit && unit && value.unit !== unit) return 'unknown';
    if (value.unit && !unit) return 'unknown';
    a = value.number;
    b = bound.number;
  }
  const outside = ['gte','after'].includes(rule.op) ? a < b : ['lte','before'].includes(rule.op) ? a > b : a !== b;
  return outside ? 'outside' : 'inside';
}
// A read page's identity for low-yield sampling: normalized URL (lower-case
// scheme and host, no fragment, no utm_* tracking, no trailing slash; the
// query stays, so result pages differ) plus a hash of the body that was read.
// Rows without a URL are identified by body alone. Regex only: the packaged
// core runs where no URL global exists.
function pageUrl(value) {
  const match = /^(https?):\/\/([^\s/?#@]+)([^\s?#]*)(\?[^\s#]*)?/iu.exec(String(value || '').trim());
  if (!match) return '';
  const query = (match[4] || '').slice(1).split('&').filter(part => part && !/^utm_/iu.test(part)).join('&');
  return match[1].toLowerCase() + '://' + match[2].toLowerCase() + (match[3] || '').replace(/\/$/u, '') + (query ? '?' + query : '');
}
function pageIdentity(row, fallback) {
  if (!row) return 'id:' + String(fallback);
  const text = str(row.text || row.output, 200000);
  let hash = 0x811c9dc5; for (let i = 0; i < text.length; i++) { hash ^= text.charCodeAt(i); hash = Math.imul(hash, 0x01000193) >>> 0; }
  return pageUrl(row.url) + '#' + hash.toString(16).padStart(8, '0');
}
function entityKey(fields, category) {
  const names = category === 'events' ? ['name','startsAt','place'] : category === 'products' ? ['model'] : ['name'];
  return names.map(name => normalize(fields[name]?.value)).join('|');
}
function qualify(row, contract, goal) {
  const missing = contract.requiredFields.filter(key => !row.fields[key]?.verified);
  const failed = [];
  for (const rule of contract.constraints) {
    const field = row.fields[rule.field];
    if (!field?.verified) continue;
    const verdict = compareConstraint(field.value, rule, goal);
    if (verdict === 'outside') failed.push(rule.field + ': ' + rule.op + ' ' + rule.value);
    if (verdict === 'unknown' && !missing.includes(rule.field)) missing.push(rule.field);
  }
  const eligible = !missing.length && !failed.length && !row.conflicts.length && !row.excludeReason;
  const evidence = eligible ? 30 : 0, actionable = eligible ? 20 : 0;
  const score = { match: row.match, evidence, actionable, diversity: row.diversity, total: row.match + evidence + actionable + row.diversity, reason: row.reason };
  return { ...row, missing, failed, eligible, score, status: row.excludeReason || failed.length ? 'excluded' : eligible ? 'verified' : Object.values(row.fields).some(field => field.verified) ? 'read' : 'discovered' };
}

export function taskEvaluationSummary(state) {
  if (!state?.contract) return null;
  const p = TASK_EVALUATION_POLICY, rows = state.items || [];
  const qualified = rows.filter(row => row.eligible);
  const ranked = qualified.slice().sort((a,b) => b.score.total - a.score.total || a.key.localeCompare(b.key));
  const primary = ranked.filter(row => row.score.total >= p.primaryScore && row.score.evidence >= p.evidenceScore).slice(0,p.primaryCount);
  const alternatives = ranked.filter(row => !primary.includes(row) && row.score.total >= p.alternativeScore).slice(0,p.alternatives);
  const uncovered = state.contract.coverage.filter(tag => !qualified.some(row => row.tags.includes(tag)));
  // A batch is low-yield when it read new pages yet added no eligible entity
  // (repeats of known entities included), or added few among many new ones.
  // Resubmitting earlier evidence reads nothing, so it is never a sample.
  const lowYield = row => (row.fresh ?? row.inspected) > 0 && row.newQualified === 0 ||
    row.inspected >= p.batch.minimumInspected && row.newQualified / row.inspected < p.batch.lowYield;
  const recent = state.batches.slice(-p.batch.consecutive);
  const diminishing = recent.length === p.batch.consecutive && recent.every(lowYield);
  const missingCount = Math.max(0, state.contract.target.minimum - qualified.length);
  // Only a count in the user's words is fixed (2026-11-07 review P1-1).
  // Otherwise the target is soft: a cited adjustment lowers it, and two
  // low-yield batches in a row end the search with what is verified.
  const soft = !state.contract.explicitCount;
  const exhausted = soft && diminishing;
  const adjusted = soft && qualified.length > 0 && (diminishing || !!state.adjustment?.evidence?.length);
  const gaps = [...(state.gaps || []), ...uncovered.map(tag => 'Coverage: ' + tag)];
  const recommendable = primary.length > 0 || adjusted && alternatives.length > 0;
  const sufficient = !state.stale && (!missingCount || adjusted) && recommendable && (!gaps.length || exhausted && adjusted);
  // One that was found counts although a detail of it could not be verified: three concerts were delivered and
  // the turn read "0/3 verified" for a price behind a login (2026-12-26). What is missing is listed with the item.
  return { version: p.version, discovered: rows.length, found: rows.filter(row => row.status !== 'excluded').length, read: rows.filter(row => row.status !== 'discovered').length,
    verified: qualified.length, recommended: primary.length, alternatives: alternatives.length,
    explicitTarget: state.contract.explicitCount?.value || null, target: state.contract.target,
    primary: primary.map(row => row.key), alternativeKeys: alternatives.map(row => row.key),
    gaps: [...gaps, ...(missingCount && !adjusted ? [`${qualified.length}/${state.contract.target.minimum} eligible entities; ${missingCount} still missing.`] : []), ...(state.stale ? ['User amendments require a revised contract and revalidation.'] : []),
      ...(exhausted && !sufficient ? ['Two batches in a row added nothing new: stop searching; deliver what is verified and state what is missing.'] : [])],
    stop: sufficient ? 'ready_for_review' : 'continue', diminishing, adjusted, exhausted,
    nextBatch: sufficient || exhausted ? 0 : state.contract.explicitCount ? p.batch.explicitAdditional : p.batch.additional,
    checkpoint: state.checkpoint === true, resourceUse: state.resourceUse || {},
  };
}

export function updateTaskEvaluation(previous, args, { goal = '', revision = 1, observations = [], resourceUse = {}, mode = TASK_EVALUATION_POLICY.defaultMode } = {}) {
  const p = TASK_EVALUATION_POLICY;
  const before = previous || { version: p.version, updates: 0, items: [], batches: [], gaps: [] };
  try {
    if (before.closed || before.updates >= p.maxUpdates) fail('Progress update limit reached. Deliver existing results with honest gaps.');
    if (!args || !['contract','batch','status'].includes(args.action)) fail('Unknown task progress action.');
    let data; try { data = typeof args.data === 'string' ? JSON.parse(args.data) : args.data; } catch { fail('data must be a JSON object.'); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) fail('data must be a JSON object.');
    let state = { ...before, updates: before.updates + 1, invalidUpdates: 0, closed: before.updates + 1 >= p.maxUpdates, error: null, resourceUse,
      checkpoint: Number(resourceUse.elapsedMs) >= p.checkpoint.milliseconds || Number(resourceUse.toolCalls) >= p.checkpoint.calls };
    if (args.action === 'contract') {
      // A hard count freezes the quantity, not omissions in the first
      // contract. A revision may only add requirements and must requalify
      // existing results under all of them.
      const frozen = before.contract && before.contract.revision === revision;
      const contract = contractFor({ ...data, mode }, goal, revision);
      const includesRule = (target, rule) => target.constraints.some(next =>
        rule.field === next.field && rule.op === next.op && rule.value === next.value);
      if (frozen && before.contract.explicitCount) {
        const previous = before.contract;
        const addsRule = contract.constraints.some(rule => !includesRule(previous, rule)) ||
          contract.requiredFields.some(field => !previous.requiredFields.includes(field)) ||
          contract.coverage.some(tag => !previous.coverage.includes(tag));
        if (!addsRule || contract.explicitCount?.value !== previous.explicitCount.value ||
            contract.explicitCount.quote !== previous.explicitCount.quote || contract.unit !== previous.unit)
          fail('Contract is frozen for this user revision: the user stated the count. Never lower the user goal.');
      }
      if (frozen && (contract.category !== before.contract.category || before.contract.constraints.some(rule => !includesRule(contract, rule)) ||
        before.contract.requiredFields.some(field => !contract.requiredFields.includes(field)) || before.contract.coverage.some(tag => !contract.coverage.includes(tag))))
        fail('A revised contract may only add requirements: keep the category and every recorded condition, required field and coverage tag. Never lower the user goal.');
      state.contract = contract; state.stale = false; state.gaps = []; state.batches = []; state.adjustment = null;
      state.items = before.items.map(row => qualify(row, state.contract, goal));
    } else if (args.action === 'batch') {
      if (!state.contract || state.contract.revision !== revision || state.stale) fail('Initialize or revise the contract before recording a batch.');
      const rows = state.items.map(row => ({ ...row })), inspected = new Set(), newlyQualified = new Set(), fresh = new Set();
      // Every page cited by an earlier batch, kept or not, by page identity:
      // the same URL with the same body read again under another call or
      // member is one page; another page of results or changed content is not.
      const page = id => pageIdentity(observations.find(row => row.id === id), id);
      const readBefore = new Set([...list(state.seenPages), ...state.items.flatMap(row => Object.values(row.fields).flatMap(field => field.evidence.map(ref => page(ref.id))))]);
      const cites = new Set();
      if (!Array.isArray(data.items) || data.items.length > 30) fail('Submit at most 30 entity candidates per batch.');
      for (const raw of data.items) {
        if (!raw || !raw.fields || typeof raw.fields !== 'object') fail('Each candidate needs fields with cited values.');
        const address = raw.fields.url?.value ?? raw.fields.url;
        const fields = Object.fromEntries(Object.entries(raw.fields).slice(0,p.maxFields).map(([name,field]) => [str(name,60),cited(field && typeof field === 'object' ? { ...field, evidence: field.evidence || raw.evidence } : { value: field, evidence: raw.evidence },observations,address)]).filter(([name,field]) => name && field));
        if (!str(String(fields.name?.value || ''))) fail('Candidate name is required.');
        const key = entityKey(fields, state.contract.category);
        if (!key.replace(/\|/g,'')) fail('Entity identity is required.');
        const oldIndex = rows.findIndex(row => row.key === key), old = rows[oldIndex];
        // Different merchants/pages merge into the same entity. Its first
        // verified source is kept (normally the top-ranked result, read first);
        // a later site only fills fields still unverified (2026-11-07 review
        // P1-1). Conflicts stay pending until a submission no longer lists them.
        const merged = { ...(old?.fields || {}) };
        for (const [name, field] of Object.entries(fields)) if (!merged[name]?.verified || (old?.missing.includes(name) && field.verified)) merged[name] = field;
        const row = qualify({ key, fields: merged, match: integer(raw.match,0,40) ? raw.match : 0,
          diversity: integer(raw.diversity,0,10) ? raw.diversity : 0, reason: str(raw.reason),
          tags: list(raw.tags).map(x => str(x,120)).slice(0,12), conflicts: list(raw.conflicts).map(x=>str(x)).slice(0,12), excludeReason: str(raw.excludeReason) }, state.contract, goal);
        if (!row.reason) { row.match = 0; row.diversity = 0; row.score.match = 0; row.score.diversity = 0; row.score.total = row.score.evidence + row.score.actionable; }
        if (!old && rows.length >= p.maxCandidates) fail('Candidate ledger is full. Deliver current scope or split the task.');
        if (oldIndex >= 0) rows[oldIndex] = row; else rows.push(row);
        // `inspected` counts newly read entities; `fresh` counts candidates read
        // from a page not cited before, repeats of known entities included.
        // Failed, snippet-only and resubmitted reads are neither.
        if (!old && Object.values(row.fields).some(field => field.verified)) inspected.add(key);
        if (Object.values(fields).some(field => field.verified && field.evidence.some(ref => !readBefore.has(page(ref.id))))) fresh.add(key);
        for (const field of Object.values(fields)) if (field.verified) for (const ref of field.evidence) cites.add(page(ref.id));
        if (row.eligible && !old?.eligible) newlyQualified.add(key);
      }
      state.items = rows;
      state.batches = [...state.batches, { inspected: inspected.size, fresh: fresh.size, newQualified: newlyQualified.size }].slice(-20);
      state.seenPages = [...new Set([...list(state.seenPages), ...cites])].slice(-400);
      state.gaps = list(data.gaps).map(x=>str(x)).filter(Boolean).slice(0,16);
      const adjustment = data.adjustment;
      if (adjustment) {
        const evidence = cited({ value: str(adjustment.reason), evidence: adjustment.evidence },observations);
        state.adjustment = evidence?.verified && str(adjustment.reason) ? { reason: str(adjustment.reason), evidence: evidence.evidence } : null;
      }
    }
    state.availableEvidence = observations.filter(row => readObservation(row)).slice(-32).map(row => ({ id:row.id, name:row.name, url:row.url, text:str(row.text || row.output,1200) }));
    state.summary = taskEvaluationSummary(state);
    return state;
  } catch (error) {
    return { ...before, updates: before.updates + 1, invalidUpdates: (before.invalidUpdates || 0) + 1, closed: before.updates + 1 >= p.maxUpdates || (before.invalidUpdates || 0) + 1 >= p.maxInvalidUpdates, error: str(error.message), summary: taskEvaluationSummary(before) };
  }
}

export function taskProgressResult(state) {
  return { ok: !state?.error, closed: state?.closed === true, error: state?.error || null, availableEvidence: state?.availableEvidence || [], contract: state?.contract, summary: taskEvaluationSummary(state),
    candidates: list(state?.items).map(row => ({ key:row.key, name:row.fields.name?.value, status:row.status, score:row.score, missing:row.missing, failed:row.failed, conflicts:row.conflicts, excludeReason:row.excludeReason,
      evidenceIds: [...new Set(Object.values(row.fields).flatMap(field=>field.evidence.map(ref=>ref.id)))] })),
    note: 'Scores rank eligible candidates; they are not probabilities. Final independent review must check source meaning and every original user requirement.' };
}

// Task-space projection (plan C, 2026-11-05). A bounded, deterministic view of
// the ledger for the execution scene, rebuilt on every update. It carries no
// evidence text: field states only, quotes only from the user's own contract.
// Tiers come from taskEvaluationSummary; this view never makes a new verdict.
export const EVALUATION_SNAPSHOT_LIMITS = Object.freeze({ candidates: 24, constraints: 8, fields: 16, coverage: 12, gaps: 4, tags: 4 });
const SNAPSHOT_TIERS = ['primary','alternative','eligible','pending','excluded'];
const SNAPSHOT_STATUSES = ['discovered','read','verified','excluded'];
const SNAPSHOT_FIELD_STATES = ['verified','failed','missing'];
const clip = (v, max) => typeof v === 'string' ? v.slice(0, max) : typeof v === 'number' && Number.isFinite(v) ? String(v).slice(0, max) : '';
// A candidate's identity in a snapshot: its ledger key when that fits in 80
// characters, else the first 71 and a hash of the whole key (FNV-1a), so two
// long keys sharing a prefix stay two candidates. Display text is clipped
// separately (`name`).
const snapshotKey = key => {
  const whole = clip(key, Infinity); if (whole.length <= 80) return whole;
  let hash = 0x811c9dc5; for (let i = 0; i < whole.length; i++) { hash ^= whole.charCodeAt(i); hash = Math.imul(hash, 0x01000193) >>> 0; }
  return `${whole.slice(0, 71)}#${hash.toString(16).padStart(8, '0')}`;
};
// Keys arriving from an older record may already collide (they were cut at
// 80 characters): later duplicates get a numbered suffix, no row is dropped.
const uniqueKeys = rows => { const seen = new Set(); return rows.map(row => { let key = row.key; for (let n = 2; seen.has(key); n++) key = `${row.key.slice(0, 76)}#${n}`; seen.add(key); return key === row.key ? row : { ...row, key }; }); };
const whole = (v, max = 1e9) => Number.isFinite(Number(v)) && v !== null && v !== '' && typeof v !== 'boolean' ? Math.max(0, Math.min(max, Math.round(Number(v)))) : 0;
const pick = (v, values, fallback) => values.includes(v) ? v : fallback;
// qualify() records failures as text; map each to the required field it concerns.
function failedFields(row) {
  const names = new Set();
  for (const text of list(row.failed).map(String)) {
    const field = /^([^:\s]{1,60}):/.exec(text)?.[1];
    if (field) names.add(field);
  }
  return names;
}
export function taskEvaluationSnapshot(state) {
  if (!state || typeof state !== 'object') return null;
  const p = TASK_EVALUATION_POLICY, L = EVALUATION_SNAPSHOT_LIMITS, contract = state.contract || null;
  const summary = taskEvaluationSummary(state);
  const primary = new Set(summary?.primary || []), alternatives = new Set(summary?.alternativeKeys || []);
  const qualified = list(state.items).filter(row => row.eligible);
  const required = list(contract?.requiredFields).slice(0, L.fields);
  const rank = row => SNAPSHOT_TIERS.indexOf(row.tier);
  const candidates = list(state.items).map(row => {
    const failed = failedFields(row);
    const tier = primary.has(row.key) ? 'primary' : alternatives.has(row.key) ? 'alternative' : row.eligible ? 'eligible' : row.status === 'excluded' ? 'excluded' : 'pending';
    return { key: snapshotKey(row.key), name: clip(row.fields?.name?.value, 80) || clip(row.key, 80), status: pick(row.status, SNAPSHOT_STATUSES, 'discovered'), tier,
      total: whole(row.score?.total, 100), evidence: whole(row.score?.evidence, 100), match: whole(row.score?.match, 100), diversity: whole(row.score?.diversity, 100),
      reason: clip(row.reason, 120), fields: Object.fromEntries(required.map(name => [clip(name, 40), !row.fields?.[name]?.verified ? 'missing' : failed.has(name) ? 'failed' : 'verified'])),
      conflicts: list(row.conflicts).length, excludeReason: clip(row.excludeReason, 80), tags: list(row.tags).slice(0, L.tags).map(tag => clip(tag, 24)) };
  }).sort((a, b) => rank(a) - rank(b) || b.total - a.total || a.key.localeCompare(b.key));
  return { v: 1, update: whole(state.updates, 1000), ok: !state.error, closed: state.closed === true, ...(state.error ? { error: clip(state.error, 200) } : {}),
    policy: { maxScore: 100, primaryScore: p.primaryScore, alternativeScore: p.alternativeScore, evidenceScore: p.evidenceScore, primaryCount: p.primaryCount,
      alternatives: p.alternatives, checkpoint: { milliseconds: p.checkpoint.milliseconds, calls: p.checkpoint.calls }, memberCalls: p.member.calls },
    contract: contract ? { revision: whole(contract.revision, 1000), category: pick(contract.category, Object.keys(p.fields), 'other'), unit: clip(contract.unit, 40),
      mode: pick(contract.mode, Object.keys(p.modes), 'standard'), target: { minimum: whole(contract.target?.minimum, p.maxCandidates), maximum: whole(contract.target?.maximum, p.maxCandidates) },
      explicit: contract.explicitCount ? { value: whole(contract.explicitCount.value, p.maxCandidates), quote: clip(contract.explicitCount.quote, 80) } : null,
      constraints: list(contract.constraints).slice(0, L.constraints).map(rule => ({ field: clip(rule.field, 40), op: pick(rule.op, ruleOps, 'eq'),
        value: typeof rule.value === 'number' && Number.isFinite(rule.value) ? rule.value : clip(rule.value, 60), quote: clip(rule.quote, 80) })),
      requiredFields: required.map(name => clip(name, 40)),
      coverage: list(contract.coverage).slice(0, L.coverage).map(tag => ({ tag: clip(tag, 32), covered: qualified.some(row => list(row.tags).includes(tag)) })) } : null,
    summary: summary ? { discovered: whole(summary.discovered, p.maxCandidates), read: whole(summary.read, p.maxCandidates), verified: whole(summary.verified, p.maxCandidates),
      recommended: whole(summary.recommended, p.primaryCount), alternatives: whole(summary.alternatives, p.alternatives), excluded: whole(candidates.filter(row => row.tier === 'excluded').length, p.maxCandidates),
      stop: pick(summary.stop, ['continue','ready_for_review'], 'continue'),
      nextBatch: whole(summary.nextBatch, 100), diminishing: summary.diminishing === true, adjusted: summary.adjusted === true, checkpoint: summary.checkpoint === true,
      gaps: list(summary.gaps).slice(0, L.gaps).map(gap => clip(gap, 160)), gapCount: whole(list(summary.gaps).length, 100), omitted: Math.max(0, candidates.length - L.candidates) } : null,
    candidates: candidates.slice(0, L.candidates),
    resource: { elapsedMs: whole(state.resourceUse?.elapsedMs), toolCalls: whole(state.resourceUse?.toolCalls), inputTokens: whole(state.resourceUse?.inputTokens) } };
}
// Scenes travel through history and sync; re-bound anything that arrives from
// another host before it reaches a reducer. Bad input becomes null, never throws.
export function normalizeEvaluationSnapshot(raw) {
  try {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.v !== 1) return null;
    const p = TASK_EVALUATION_POLICY, L = EVALUATION_SNAPSHOT_LIMITS, object = v => v && typeof v === 'object' && !Array.isArray(v) ? v : null;
    const c = object(raw.contract), s = object(raw.summary), policy = object(raw.policy) || {}, resource = object(raw.resource) || {};
    const score = (v, fallback) => Number.isFinite(Number(v)) && v !== null && typeof v !== 'boolean' ? whole(v, 100) : fallback;
    const required = c ? list(c.requiredFields).slice(0, L.fields).map(name => clip(name, 40)).filter(Boolean) : [];
    return { v: 1, update: whole(raw.update, 1000), ok: raw.ok !== false, closed: raw.closed === true, ...(raw.error ? { error: clip(raw.error, 200) } : {}),
      policy: { maxScore: 100, primaryScore: score(policy.primaryScore, p.primaryScore), alternativeScore: score(policy.alternativeScore, p.alternativeScore),
        evidenceScore: score(policy.evidenceScore, p.evidenceScore), primaryCount: whole(policy.primaryCount ?? p.primaryCount, 20), alternatives: whole(policy.alternatives ?? p.alternatives, 20),
        checkpoint: { milliseconds: whole(object(policy.checkpoint)?.milliseconds ?? p.checkpoint.milliseconds, 86400000), calls: whole(object(policy.checkpoint)?.calls ?? p.checkpoint.calls, 10000) },
        memberCalls: whole(policy.memberCalls ?? p.member.calls, 1000) },
      contract: c ? { revision: whole(c.revision, 1000), category: pick(c.category, Object.keys(p.fields), 'other'), unit: clip(c.unit, 40), mode: pick(c.mode, Object.keys(p.modes), 'standard'),
        target: { minimum: whole(object(c.target)?.minimum, p.maxCandidates), maximum: whole(object(c.target)?.maximum, p.maxCandidates) },
        explicit: object(c.explicit) ? { value: whole(c.explicit.value, p.maxCandidates), quote: clip(c.explicit.quote, 80) } : null,
        constraints: list(c.constraints).slice(0, L.constraints).filter(object).map(rule => ({ field: clip(rule.field, 40), op: pick(rule.op, ruleOps, 'eq'),
          value: typeof rule.value === 'number' && Number.isFinite(rule.value) ? rule.value : clip(rule.value, 60), quote: clip(rule.quote, 80) })),
        requiredFields: required,
        coverage: list(c.coverage).slice(0, L.coverage).filter(object).map(row => ({ tag: clip(row.tag, 32), covered: row.covered === true })).filter(row => row.tag) } : null,
      summary: s ? { discovered: whole(s.discovered, p.maxCandidates), read: whole(s.read, p.maxCandidates), verified: whole(s.verified, p.maxCandidates),
        recommended: whole(s.recommended, 20), alternatives: whole(s.alternatives, 20), stop: pick(s.stop, ['continue','ready_for_review'], 'continue'), nextBatch: whole(s.nextBatch, 100),
        diminishing: s.diminishing === true, adjusted: s.adjusted === true, checkpoint: s.checkpoint === true,
        gaps: list(s.gaps).slice(0, L.gaps).map(gap => clip(gap, 160)).filter(Boolean), omitted: whole(s.omitted, p.maxCandidates),
        ...(s.excluded == null ? {} : { excluded: whole(s.excluded, p.maxCandidates) }), ...(s.gapCount == null ? {} : { gapCount: whole(s.gapCount, 100) }) } : null,
      candidates: uniqueKeys(list(raw.candidates).slice(0, L.candidates).filter(object).map(row => ({ key: clip(row.key, 80), name: clip(row.name, 80) || clip(row.key, 80),
        status: pick(row.status, SNAPSHOT_STATUSES, 'discovered'), tier: pick(row.tier, SNAPSHOT_TIERS, 'pending'),
        total: whole(row.total, 100), evidence: whole(row.evidence, 100), match: whole(row.match, 100), diversity: whole(row.diversity, 100), reason: clip(row.reason, 120),
        fields: Object.fromEntries(required.map(name => [name, pick(object(row.fields)?.[name], SNAPSHOT_FIELD_STATES, 'missing')])),
        conflicts: whole(row.conflicts, 100), excludeReason: clip(row.excludeReason, 80), tags: list(row.tags).slice(0, L.tags).map(tag => clip(tag, 24)).filter(Boolean) })).filter(row => row.key)),
      resource: { elapsedMs: whole(resource.elapsedMs), toolCalls: whole(resource.toolCalls), inputTokens: whole(resource.inputTokens) } };
  } catch { return null; }
}

export function taskEvaluationOperation(input) {
  if (input.action === 'snapshot') return taskEvaluationSnapshot(input.state);
  if (input.action === 'allocation') {
    const budget = input.budget, p = TASK_EVALUATION_POLICY.member;
    const remaining = budget ? Math.max(0,budget.maxInputTokens - (budget.used?.inputTokens || 0) - (budget.delivery?.inputTokens || 0) - (budget.pendingInput || 0) - p.leadInputReserve) : p.inputTokens;
    return { allowed: remaining >= p.minimumInput, maxInputTokens: Math.min(p.inputTokens,remaining), maxToolCalls: p.calls, deadlineMs: memberDeadlineMs(input.rounds) };
  }
  if (input.action === 'presentation') return taskProgressPresentation(input.result,input.locale);
  if (input.action === 'definition') return TASK_PROGRESS_DEFINITION;
  if (input.action === 'policy') return TASK_EVALUATION_POLICY;
  if (input.action === 'result') return taskProgressResult(input.state);
  return updateTaskEvaluation(input.state,input.args,input.context);
}

// The user named a number and fewer were found. A ledger the Agent never wrote in says nothing about that:
// three concerts were delivered with "0/3" beside them (2026-12-26).
export const countMissed = summary => summary?.discovered > 0 && summary.explicitTarget > summary.found;

export function taskProgressPresentation(result, locale = 'en') {
  const lang = String(locale).split(/[-_]/)[0];
  const words = ({ zh:['任务评估','发现','已核实','主推','备选','待补充','评分','缺少'], en:['Task evaluation','Discovered','Verified','Recommended','Alternatives','Gaps','Score','Missing'], ja:['タスク評価','発見','確認済み','おすすめ','候補','未解決','評価','不足'], ko:['작업 평가','발견','확인','추천','대안','미해결','점수','누락'], es:['Evaluación','Encontrados','Verificados','Recomendados','Alternativas','Pendiente','Puntuación','Falta'] })[lang] || ['Task evaluation','Discovered','Verified','Recommended','Alternatives','Gaps','Score','Missing'];
  const s = result?.summary;
  const count = s?.discovered ? `${words[1]} ${s.found}${s.explicitTarget ? '/' + s.explicitTarget : ''} · ${words[2]} ${s.verified} · ${words[3]} ${s.recommended} · ${words[4]} ${s.alternatives}` : '';
  const rows = list(result?.candidates).slice(0,30).map(row => `${row.name}: ${words[6]} ${row.score.total}/100 · ${row.score.reason || ''}${row.missing.length ? ' · ' + words[7] + ': ' + row.missing.join(', ') : ''}${row.failed.length || row.conflicts.length || row.excludeReason ? ' · ' + [...row.failed,...row.conflicts,row.excludeReason].filter(Boolean).join('; ') : ''}`);
  return { name: words[0], output: [count,result?.error,...rows,...(s?.gaps?.length ? [words[5] + ': ' + s.gaps.join('; ')] : [])].filter(Boolean).join('\n') };
}
