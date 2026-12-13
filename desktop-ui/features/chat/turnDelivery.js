// A transaction outlives its toolbar and is never re-used by another send.
export function createTurnDelivery(chatId, requestId, revision) {
  return { chatId, requestId, revision, entries: [], closed: false };
}

// The stream's final receipt is authoritative even before the POST ack arrives.
// For older servers, match a returned string only once and only to a confirmed
// POST. Missing policy confirmation, unknown, rejected or interrupted
// entries require explicit recovery.
export function settleSupplements(turn, receipt, success) {
  turn.closed = true;
  const used = new Set(receipt?.usedSupplementIds || []);
  const unused = (receipt?.unusedSupplements || []).map((text, index) => ({
    text, id: receipt.unusedSupplementIds?.[index],
  }));
  const followUp = [], recover = [];
  for (const entry of turn.entries) {
    const index = unused.findIndex(row => row.id ? row.id === entry.id : row.text === entry.text);
    if (index >= 0) unused.splice(index, 1);
    if (!success) {
      // Previously consumed entries belong to the saved question. Return the
      // rest, including pending requests and legacy responses without receipts.
      if (!receipt?.messageSaved || !used.has(entry.id)) recover.push(entry);
    } else if (index >= 0 && receipt?.supplementRequiresReview !== false) {
      // An independent turn cannot inherit the original permission ceiling.
      recover.push(entry);
    } else if (index >= 0 && entry.status === 'accepted') {
      followUp.push(entry.text);
    } else if (!used.has(entry.id) && (entry.status !== 'accepted' || receipt?.usedSupplementIds)) {
      recover.push(entry);
    }
  }
  for (const row of unused) recover.push(row);
  return { followUp, recover };
}
