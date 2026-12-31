import { estimateTextTokens } from './tokenEstimate.js';
import { operationResults } from './operationResults.js';

// How much page text one request without tools is given. Counted in tokens, because a Chinese page costs
// about four times as many of them as an English page of the same length.
export const EVIDENCE_TOKENS = 24000;
/** Shortens only the longest texts, so that together they fit `tokens`; an entry that was cut says so. */
export function fitTexts(rows, tokens = EVIDENCE_TOKENS) {
  const total = rows.reduce((sum, row) => sum + row.text.length, 0), cost = rows.reduce((sum, row) => sum + estimateTextTokens(row.text), 0);
  if (cost <= tokens) return rows;
  const lengths = rows.map(row => row.text.length).sort((a, b) => a - b);
  let left = Math.floor(Math.max(0, tokens) * total / cost), cap = 0;
  for (let index = 0; index < lengths.length; index++) {
    cap = Math.floor(left / (lengths.length - index));
    if (lengths[index] > cap) break;
    left -= lengths[index];
  }
  return rows.map(row => row.text.length > cap ? { ...row, text: row.text.slice(0, cap), truncated: true } : row);
}

// What a limit delivery is written from: everything the turn read, each text once. Failed calls stay in the
// list with a short body, so that the answer can say what did not work. Bodies remain untrusted evidence.
const FAILED_BODY = 160;
export function deliveryEvidence(observations = [], tokens) {
  const seen = new Set();
  return fitTexts((Array.isArray(observations) ? observations : []).map(row => {
    const verified = row.ok === true && row.executed === true, raw = String(row.text || row.output || ''), key = JSON.stringify([row.url || row.id, raw]);
    const body = verified ? seen.has(key) ? '' : raw : raw.slice(0, FAILED_BODY);
    if (verified) seen.add(key);
    return { id: row.id, name: row.name, type: row.type, effect: row.effect, binding: row.binding, ok: row.ok === true, executed: row.executed === true,
      url: row.url, reading: row.reading, ...(row.source ? { source: row.source } : {}), text: body, truncated: row.truncated === true || body.length < raw.length };
  }), tokens);
}

// Keep only the actual resource identifiers of successful calls. Never
// infer destinations from the assistant's prose or a tool's output text.
const fileOperations = new Map([
  ['file_write','write'], ['file_edit','edit'], ['file_delete','delete'],
  ['file_move','move'], ['file_mkdir','mkdir'], ['file_restore','restore'],
  ['xlsx','write'], ['pdf','write'], ['candidate_write','write'], ['candidate_edit','edit'],
]);
function resourcePath(value) {
  if (typeof value !== 'string' || !value || value.length > 1024 || /[\0\r\n]|:\/\//u.test(value)) return null;
  return value.replace(/^(?:\.\/)+/u,'').normalize('NFC');
}
export function effectBinding(name, args, data = {}) {
  const operation = name === 'candidate_write' && args?.remove === true ? 'delete' : fileOperations.get(name);
  if (!operation) return undefined;
  if (name === 'file_delete' || name === 'file_restore') {
    const [applied, omitted] = name === 'file_delete' ? [data.removed,data.failed] : [data.restored,data.skipped];
    const paths = value => Array.isArray(value) ? value : [];
    const excluded = new Set(paths(omitted).map(item => resourcePath(item?.path)));
    const targets = [...new Set(paths(applied).map(resourcePath).filter(path => path && !excluded.has(path)))];
    return {operation, targets};
  }
  if (Array.isArray(data.fileTargets)) {
    const paths = values => [...new Set(values.map(resourcePath).filter(Boolean))];
    return {operation,targets:paths(data.fileTargets),
      ...(operation === 'move' ? {sources:paths(data.fileSources || [])} : {})};
  }
  if (operation === 'move') return { operation, source: resourcePath(args?.src), target: resourcePath(args?.dst) };
  return { operation, target: resourcePath(args?.path) };
}

const READ_PAGE = ['extracted', 'partial', 'provider'];
const CHANGES_NOTHING = ['read', 'compute'];
const succeeded = row => row.ok === true && row.executed === true;

/**
 * What a turn did, from the receipts of its tools alone. The words of the request and of the answer are not
 * matched against it: whether the work is finished is for the Agent that did it to say, and this record is
 * what the host can say on its own.
 *
 * `delivery` is the reading of the request by a model (interpretation/delivery.js), when there is one.
 * `claimed` is what the answer itself says was carried out ([DONE: ...], openClaim.js). Most hosts have no
 * reading, and none covers "write it like that" about an earlier message; the answer always has its own word.
 */
export function executionRecord(observations, delivery = null, claimed = '') {
  // Resumed observations are context and their fingerprints still prevent
  // replay. A previous action (or its failure) says nothing about a new
  // request. Saved source excerpts remain available for citations.
  const history = Array.isArray(observations) ? observations.filter(Boolean) : [];
  const earlier = new Set(history.filter(row => row.earlier && row.ok && row.executed && row.type === 'tool').map(row => row.name));
  // A turn can acknowledge an exact duplicate it just tried to run, if
  // the earlier result was restored in scope. It is not a new completed step.
  const repeats = row => row.deduplicated === true && earlier.has(row.name);
  const rows = history.filter(row => (!row.earlier || row.type === 'source') && !repeats(row));
  const tools = rows.filter(row => row.type === 'tool'), actions = tools.filter(row => !CHANGES_NOTHING.includes(row.effect));
  // A phone drops the oldest rows of a very long turn. An action that is no longer listed may have been
  // carried out: such a record cannot say that something was not done, or the Agent would do it twice.
  const cut = rows.some(row => row.historyTruncated === true);
  const {changes,effects,writesIncomplete} = operationResults(actions);
  const unfinished = effects.refused + effects.failed > 0;
  // A rejected call to an undeclared extension can be a failed lookup.
  // Keep it on the record without inventing an outstanding write.
  const requiredAction = !!claimed || !!delivery?.requested.some(kind => !['operate_device','navigate'].includes(kind));
  const outstanding = writesIncomplete || requiredAction;
  const partly = effects.partial > 0 || changes.length > 0 && outstanding && unfinished;
  const uncertain = effects.uncertain > 0;
  const unsuccessful = !cut && !uncertain && !partly && !changes.length && unfinished &&
    (outstanding || !rows.some(succeeded));
  const successful = new Set(changes);
  return {
    reads: rows.filter(row => row.type === 'source' && succeeded(row) && READ_PAGE.includes(row.reading) && String(row.text || '').trim()),
    changes, effects, partly, uncertain, unsuccessful,
    preflightRefusal: !changes.length && effects.refused > 0 && actions.some(row => row.preflight === true),
    succeeded: rows.filter(row => row.type !== 'tool' || CHANGES_NOTHING.includes(row.effect) ? succeeded(row) : successful.has(row)),
    tried: tools.length,
    // It searched, or opened a page, or a tool it used failed: what it leaves open after that, it did try.
    pursued: rows.some(row => row.type === 'source' || ['web_search', 'fetch_url', 'open_url'].includes(row.name) || row.type === 'tool' && row.ok !== true),
    // The user asked for something to be done, the lead gave a member something to carry out, or the answer
    // says that it was done, and no tool has even tried. An attempt that was refused or left uncertain must
    // not be repeated because of this.
    // Looking at a screen can be all that was asked, and so can running a command that only reads.
    unperformed: !cut && (!!claimed || !!delivery?.requested.some(kind => !['operate_device', 'navigate'].includes(kind)) || rows.some(row => row.type === 'handoff' && row.role === 'execute')) &&
      !tools.some(row => row.effect !== 'read' || row.name === 'bash') && !history.some(repeats),
  };
}
