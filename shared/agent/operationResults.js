// A host receipt describes an attempt. It is not authority to execute it.
// Keep operation IDs and resource aliases in the ephemeral observation only.
// Tool arguments can name a requested file, never prove a write or a replay.
const token = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,256}$/.test(value);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const states = new Set(['refused', 'failed', 'uncertain', 'partial', 'succeeded']);
// Protocol rejections do not represent an attempted change. Their paired
// error rows still belong to the model transcript and the execution log.
const outside = new Set(['UNKNOWN_TOOL','INVALID_ARGS','INVALID_TOOL_ARGUMENTS','TOOL_NOT_LOADED','ROUTE_DENIED','TOO_MANY_CALLS','ALREADY_EXECUTED']);
export const notAdmitted = (code,ok,executed) => !ok && !executed && outside.has(code);
const file = name => name === 'file_write' || name === 'file_edit';
const changed = row => row.ok === true && row.executed === true && row.binding?.targets?.length !== 0;
const appliedSome = row => row.ok !== true && row.executed === true && row.binding?.targets?.length > 0;

// Only file tools with a complete, internally consistent host readback may
// label their bytes verified. A verified file is not proof of the entire goal.
export function operationReceipt(row, receipt) {
  if (!receipt || typeof receipt !== 'object') return undefined;
  const { operationId, outcome, replayed, verification } = receipt;
  const result = {};
  if (token(operationId)) result.operationId = operationId;
  if (states.has(outcome)) result.outcome = outcome;
  if (replayed === true) result.replayed = true;
  if (file(row.name) && row.ok && (receipt.verified !== undefined || receipt.readBack !== undefined || verification !== undefined)) {
    if (receipt.verified === true && receipt.readBack === true && verification?.method === 'readback' &&
        hash(verification.sha256) && hash(receipt.fileVersion) && Number.isSafeInteger(verification.bytes) &&
        verification.bytes >= 0 && verification.bytes === receipt.bytes && (row.executed || result.replayed)) {
      result.verification = { method:'readback', sha256:verification.sha256, bytes:verification.bytes, fileVersion:receipt.fileVersion };
    } else result.outcome = 'uncertain';
  }
  return Object.keys(result).length ? result : undefined;
}

function verdict(row) {
  const {outcome, replayed, operationId} = row.receipt || {};
  if (outcome === 'uncertain' || replayed && !operationId) return 'uncertain';
  if (row.notAdmitted) return null;
  if (outcome === 'refused' || outcome === 'failed') return outcome;
  if (outcome === 'partial' || appliedSome(row)) return 'partial';
  if (changed(row) || replayed && outcome === 'succeeded' && row.ok === true && row.binding?.targets?.length !== 0) return 'succeeded';
  if (outcome === 'succeeded') return 'uncertain';
  // An ordinary non-zero command exit is itself a result. An interruption
  // with unknown effect was handled above, even if no response came back.
  if (row.executed && row.effect === 'unknown') return null;
  return row.executed ? 'failed' : 'refused';
}

// An operation and a resource have different identities. A retry with a new
// operation ID can resolve an earlier known failure on the same file. A
// replay, a different destination, or an unrelated success cannot.
function resources(row) {
  const binding = row.binding || row.requested;
  if (!binding || !(file(row.name) || row.name === 'file_mkdir')) return [];
  return (Array.isArray(binding.targets) ? binding.targets : [binding.target]).filter(path => typeof path === 'string' && path.length);
}
function sameResource(a, b) {
  const left = resources(a), right = resources(b);
  return a.name === b.name && (left.length || right.length ? left.some(target => right.includes(target)) :
    JSON.stringify(a.binding || null) === JSON.stringify(b.binding || null));
}

export function operationResults(actions) {
  const operations = new Map(), attempts = [];
  let replayed = 0;
  for (const row of actions) {
    const outcome = verdict(row);
    if (!outcome) continue;
    const key = row.receipt?.operationId;
    const previous = key && operations.get(key);
    if (row.receipt?.replayed) replayed++;
    if (previous) {
      const before=previous.row.receipt?.verification, after=row.receipt?.verification;
      // Replays from the durable ledger intentionally omit file metadata.
      const different = !sameResource(previous.row,row) || before && after &&
        (before.fileVersion!==after.fileVersion || before.sha256!==after.sha256 || before.bytes!==after.bytes);
      // A contradictory duplicate is not a second action or a second proof.
      if (different || previous.outcome !== outcome) previous.outcome = 'uncertain';
      continue;
    }
    const attempt = {row,outcome};
    if (key) operations.set(key,attempt);
    attempts.push(attempt);
  }

  const effects = {succeeded:0,refused:0,failed:0,uncertain:0,partial:0,replayed,verified:0};
  const repaired = new Set(), confirmed = [];
  let writesIncomplete = false;
  // Look back only from actual later commits. An uncertain write never
  // becomes certain solely because another operation named the same path.
  for (let index=attempts.length-1;index>=0;index--) {
    const {row,outcome} = attempts[index];
    const keys = resources(row).map(path => JSON.stringify([row.name,path]));
    if ((outcome === 'refused' || outcome === 'failed') && keys.some(key=>repaired.has(key))) continue;
    const proposedOnly = row.preflight === true && outcome === 'refused' && !row.executed && !row.ok;
    if (row.effect === 'write' && outcome !== 'succeeded' && !proposedOnly) writesIncomplete = true;
    effects[outcome]++;
    if (outcome !== 'succeeded') continue;
    if (!row.receipt?.replayed) for (const key of keys) repaired.add(key);
    if (row.receipt?.verification) effects.verified++;
    confirmed.push(row);
  }
  return {effects,changes:confirmed.reverse(),writesIncomplete};
}
