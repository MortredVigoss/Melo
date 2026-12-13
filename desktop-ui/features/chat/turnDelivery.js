// A receipt can arrive before the acknowledgement for an individual POST.
// Consume each id once. Only a confirmed unused/rejected entry may be sent
// on the next turn. Unknown entries remain available for manual review.
export function settleSupplements(entries, receipt, delivered) {
  const used = new Set(Array.isArray(receipt?.usedSupplementIds) ? receipt.usedSupplementIds : []);
  const ids = receipt?.unusedSupplementIds;
  const identified = Array.isArray(ids) || Array.isArray(receipt?.usedSupplementIds);
  const unused = (Array.isArray(receipt?.unusedSupplements) ? receipt.unusedSupplements : [])
    .map((text, i) => ({text, id: ids?.[i]}));
  const followUp = [], returned = [], unknown = [];
  for (const entry of entries) {
    if (entry.settled) continue;
    const index = unused.findIndex(row => identified ? row.id === entry.id : row.text === entry.text);
    if (index >= 0) unused.splice(index, 1);
    if (!used.has(entry.id)) {
      if (!delivered) {
        (entry.status === 'unknown' ? unknown : returned).push(entry.text);
      } else if (index >= 0 && (identified || entry.status === 'accepted')) {
        followUp.push(entry.text);
      } else if (entry.status === 'pending' && index < 0) {
        continue; // late acknowledgement will reconcile only this entry
      } else if (entry.status === 'rejected') {
        followUp.push(entry.text);
      } else if (identified || entry.status !== 'accepted') {
        unknown.push(entry.text);
      }
    }
    entry.settled = true;
  }
  // Older local servers reported only an ordered list of unused strings.
  if (delivered && !identified) for (const row of unused) followUp.push(row.text);
  return {followUp, returned, unknown};
}

// Match a prepared image retry independently of unrelated drafts and the
// current model selection. Object key order is not part of a request.
export function retryKey(input) {
  return JSON.stringify(input, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
}
