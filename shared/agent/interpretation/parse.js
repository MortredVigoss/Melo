import { AGENT_LOOP_CONTRACT } from '../loopContract.js';
import { REPLY_LOCALES } from '../locale.js';
import { UNSPACED_SCRIPT } from '../unspacedScripts.js';
import { interpretationInput } from './request.js';
import { CAPABILITY_NAMES, EFFECT_KINDS, LIMIT_NAMES, MEDIUMS, RESTRICTION_FLAGS, RISKS, TASK_TYPES } from './schema.js';

const POLICY = AGENT_LOOP_CONTRACT.interpretation;
const record = value => !!value && typeof value === 'object' && !Array.isArray(value);
const oneOf = (value, names) => names.includes(value) ? value : null;
const flag = value => typeof value === 'boolean' ? value : null;
const failure = reason => ({ ok: false, reason });

function replyObject(reply) {
  const body = String(reply || '');
  const start = body.indexOf('{'), end = body.lastIndexOf('}');
  if (start < 0 || end < start) return null;
  try { const value = JSON.parse(body.slice(start, end + 1)); return record(value) ? value : null; } catch { return null; }
}

// Case, width and spacing may differ in a copied quotation; its words may not.
const folded = value => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
const MARKER = /\[(?:quoted|link \d+)\]/gu;
const UNSPACED = new RegExp(UNSPACED_SCRIPT, 'gu');
const wordCharacter = value => /^[\p{L}\p{M}\p{N}]$/u.test(value) && !new RegExp(UNSPACED_SCRIPT, 'u').test(value);

/** A letter or a fragment occurs in almost any message and proves nothing. */
function substantial(quote, { minLetters, minIdeographs }) {
  const words = quote.replace(MARKER, ' ');
  return (words.match(UNSPACED) || []).length >= minIdeographs || (words.replace(UNSPACED, ' ').match(/\p{L}/gu) || []).length >= minLetters;
}

/** Whole words only, in scripts that separate them. */
function contains(text, quote) {
  const first = wordCharacter([...quote][0]), last = wordCharacter([...quote].at(-1));
  for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + 1)) {
    const before = [...text.slice(Math.max(0, at - 2), at)].at(-1) || ' ', after = [...text.slice(at + quote.length, at + quote.length + 2)][0] || ' ';
    if (!(first && wordCharacter(before)) && !(last && wordCharacter(after))) return true;
  }
  return false;
}

const foldedInput = ({ message, previous }) => ({ message: folded(message), previous: previous.map(folded) });

/** 'message', the distance back to an earlier message (1 = the latest one), or null. */
function quotationSource(value, texts, needed) {
  if (typeof value !== 'string' || value.length > POLICY.limits.quoteChars) return null;
  const quote = folded(value);
  // A message that consists of the quotation only is proof however short it is.
  if (!quote || !(substantial(quote, needed) || texts.message === quote)) return null;
  if (contains(texts.message, quote)) return 'message';
  const at = texts.previous.findLastIndex(row => contains(row, quote));
  return at < 0 ? null : texts.previous.length - at;
}

/** A limit that cannot be read fails the reading; it is never dropped silently. */
function readRestrictions(value, input, resumes) {
  if (!Array.isArray(value) || value.length > POLICY.limits.restrictions) return null;
  const rows = [], texts = foldedInput(input);
  for (const row of value) {
    if (!record(row) || !LIMIT_NAMES.includes(row.limit)) return null;
    const source = quotationSource(row.quote, texts, POLICY.limits.quotation);
    // Each limit ends with its own task. One whose words cannot be found, or
    // whose duration is unclear, is kept: a limit can only remove tools.
    if (typeof source === 'number' && resumes === false && row.standing === false) continue;
    rows.push({ limit: row.limit, source: source === null ? 'unverified' : source === 'message' ? 'message' : 'previous' });
  }
  const names = new Set(rows.map(row => row.limit));
  return {
    ...Object.fromEntries(RESTRICTION_FLAGS.map(name => [name, names.has(name)])),
    deniedCapabilities: CAPABILITY_NAMES.filter(name => names.has(name)),
    deniedEffects: EFFECT_KINDS.filter(kind => names.has(kind) || [...names].some(name => POLICY.denials[name]?.includes(kind))),
    sources: rows,
  };
}

function readEffects(value, input, resumes, denied) {
  if (!Array.isArray(value)) return null;
  const rows = [], texts = foldedInput(input.proof);
  for (const row of value.slice(0, POLICY.limits.effects)) {
    if (!record(row) || !EFFECT_KINDS.includes(row.kind)) continue;
    const source = quotationSource(row.target, texts, POLICY.limits.request);
    const confidence = typeof row.confidence === 'number' && row.confidence >= 0 && row.confidence <= 1 ? row.confidence : 0;
    // Only this message, or the message directly before one that resumes it,
    // can ask for an effect. Anything older may have been ended since.
    const verified = source === 'message' || (source === 1 && resumes === true);
    rows.push({ kind: row.kind, medium: oneOf(row.medium, MEDIUMS), revises: flag(row.revises),
      ...(source==='message' && row.kind==='generate_media' && row.medium==='image' &&
        ['confirm','revise'].includes(row.imagePlanUpdate) ? {imagePlanUpdate:row.imagePlanUpdate} : {}),
      ...(verified && row.kind === 'generate_media' && ['each','together'].includes(row.imageGrouping) ? {imageGrouping:row.imageGrouping} : {}), target: verified ? row.target.trim() : '', confidence, verified, current: source === 'message', denied: denied.includes(row.kind) });
  }
  return rows;
}

/**
 * Check a reply against the text it was asked to read. Unreadable limits or
 * effects fail the whole interpretation; any other unreadable field is null.
 */
export function parseInterpretation(reply, turn = {}) {
  const value = replyObject(reply);
  if (!value) return failure('INVALID_JSON');
  const input = interpretationInput(turn);
  const resumes = input.picked || flag(value.continuesPrevious);
  const restrictions = readRestrictions(value.restrictions, input, resumes);
  if (!restrictions) return failure('INVALID_RESTRICTIONS');
  const effects = readEffects(value.requestedEffects, input, resumes, restrictions.deniedEffects);
  if (!effects) return failure('INVALID_EFFECTS');
  return { ok: true, value: {
    version: 1,
    truncated: input.truncated,
    clipped: input.clipped,
    taskType: oneOf(value.taskType, TASK_TYPES),
    risk: oneOf(value.risk, RISKS),
    restrictions,
    effects,
    // An entry that could not be read may have been any request.
    effectsComplete: effects.length === value.requestedEffects.length,
    needsCurrentData: flag(value.needsCurrentData),
    continuesPrevious: resumes,
    replyLanguage: oneOf(value.replyLanguage, REPLY_LOCALES),
    refersToPreviousAttachment: flag(value.refersToPreviousAttachment),
    urlsToRead: Array.isArray(value.linksToRead) ? input.links.filter((_, index) => value.linksToRead.includes(index + 1)) : [],
  } };
}

// The words were found and nothing forbids the effect. How sure the reading is comes on top.
const possible = row => row.verified && !row.denied;
export const possibleEffects = interpretation => (interpretation?.effects || []).filter(possible);

/** The effects the user asks for: their words found, enough confidence and no denial. */
export const requestedEffects = interpretation => possibleEffects(interpretation).filter(row => row.confidence >= POLICY.authorizeConfidence);

/** A picture is the only medium the hosts can produce by themselves, and the only one a request can clear. */
const asksForPicture = row => row.kind === 'generate_media' && row.medium === 'image';
export const requestsPicture = interpretation => requestedEffects(interpretation).some(asksForPicture);

/** The same, asked for in this very message and not in one before it. */
export const requestsPictureNow = interpretation => requestedEffects(interpretation).some(row => row.current && asksForPicture(row));

// A confirmation can only preserve an existing edit batch. It cannot grant a
// new operation or change the inputs of an already dispatched request.
export function imageBatchChange(reading, grouping) {
  if (!requestsPictureNow(reading)) return null;
  const [effect] = requestedEffects(reading);
  if (reading.effects.length !== 1 || !effect || effect.imagePlanUpdate === 'revise' ||
      (effect.imageGrouping && effect.imageGrouping !== grouping)) return 'changed';
  if (reading.effectsComplete===true && !reading.truncated && !reading.clipped &&
      grouping && effect.imageGrouping === grouping && effect.imagePlanUpdate === 'confirm' &&
      effect.revises === true && reading.continuesPrevious === true && !reading.urlsToRead?.length) return null;
  return 'unconfirmed';
}

export function requestsEffect(interpretation, kinds) {
  const wanted = Array.isArray(kinds) ? kinds : [kinds];
  return requestedEffects(interpretation).some(row => wanted.includes(row.kind));
}

/** The user may have asked for this, but not clearly enough to go ahead without a question. */
export function mayRequestEffect(interpretation, kinds) {
  const wanted = Array.isArray(kinds) ? kinds : [kinds];
  return !requestsEffect(interpretation, wanted) && possibleEffects(interpretation).some(row => wanted.includes(row.kind));
}
