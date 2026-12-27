import { turnLifecycle } from '../../../shared/agent/turnLifecycle.js';

// A final frame can arrive before the HTTP acknowledgements. Only a
// consistent, saved receipt may retire a note, including one held on a
// previous disconnect. A disagreement parks the remaining batch for review.
export function supplementReceipt(entries, result = {}) {
  const { unusedSupplementIds, unusedSupplements, messageSaved, replayed } = result;
  const metadata = result.assistantMessage?.metadata;
  const recorded = metadata?.usedSupplementIds;
  const usedSupplementIds = result.usedSupplementIds ?? recorded;
  const valid = rows => rows == null || (Array.isArray(rows) && rows.every(v => typeof v === 'string' && v.length > 0));
  const hold = {supplementRequiresReview:true, usedSupplementIds:[], replayed};
  if ((messageSaved !== undefined && messageSaved !== true) ||
      !valid(usedSupplementIds) || !valid(unusedSupplementIds) || !valid(recorded)) return hold;
  const unused = unusedSupplementIds || [];
  const texts = unusedSupplements || [];
  const ids = new Set(unused);
  const used = new Set(usedSupplementIds);
  // Disputed IDs need manual review. Other independently committed IDs
  // stay retired, even if an unused string in the batch was damaged.
  const committed = recorded && new Set(recorded);
  hold.usedSupplementIds = [...used].filter(id => !ids.has(id) && (!committed || committed.has(id)));
  if (committed && hold.usedSupplementIds.length !== recorded.length) return hold;
  if (!valid(unusedSupplements) || (unusedSupplementIds && unused.length !== texts.length) ||
      ids.size !== unused.length || hold.usedSupplementIds.length !== (usedSupplementIds?.length || 0)) return hold;
  const byId = new Map(entries.map(row => [row.id,row.text]));
  if (unused.some((id,i) => !byId.has(id) || byId.get(id) !== texts[i])) return hold;
  return { usedSupplementIds, unusedSupplementIds, unusedSupplements,
    saved:messageSaved === true || result.outcome === 'completed', replayed:replayed === undefined ? false : replayed,
    supplementRequiresReview:result.supplementRequiresReview !== false ||
      (metadata?.supplementRequiresReview !== undefined && metadata.supplementRequiresReview !== false) };
}

// Resolve the whole batch in submission order. A pending HTTP result has a
// bounded timeout in api.js. No later entry can be sent while we wait.
export function settleSupplements(entries, receipt, {delivered, current, requiresReview}) {
  let pending = false;
  const used = new Set(Array.isArray(receipt?.usedSupplementIds) ? receipt.usedSupplementIds : []);
  const ids = receipt?.unusedSupplementIds;
  const identified = Array.isArray(ids) || Array.isArray(receipt?.usedSupplementIds);
  const unused = (Array.isArray(receipt?.unusedSupplements) ? receipt.unusedSupplements : [])
    .map((text, i) => ({text, id: ids?.[i]}));
  const followUp = [], unknown = [];
  for (const entry of entries) {
    if (used.has(entry.id)) continue;
    const index = unused.findIndex(row => identified ? row.id === entry.id : row.text === entry.text);
    if (index >= 0) unused.splice(index, 1);
    if (entry.status === 'pending' && index < 0) pending = true;
    const confirmedUnused = index >= 0 && (identified || entry.status === 'accepted');
    if (!delivered || unknown.length || (entry.status !== 'rejected' && !confirmedUnused &&
        (identified || entry.status !== 'accepted'))) {
      unknown.push(entry);
    } else if (confirmedUnused || entry.status === 'rejected') {
      followUp.push(entry);
    }
  }
  // Older servers reported only unused strings. Never append an unowned
  // leftover after a missing receipt or duplicate a known entry.
  if (delivered && !identified && !unknown.length) {
    for (const row of unused) followUp.push(row);
  }
  const facts = { action:'continuation', delivered, current, pending,
    saved:receipt?.saved, replayed:receipt?.replayed,
    requiresReview:requiresReview || receipt?.supplementRequiresReview !== false };
  return {followUp, unknown, facts, decision:turnLifecycle(facts).decision};
}

// A restored model input can begin with slash syntax. Replaying it (or
// executing it as a new request) must never invoke an editor shortcut.
export function isLiteralRecovery(editor, owner, content) {
  const retry = editor.composerRetry || editor.restartRisk;
  if (retry?.chatId === owner && retry.content === content) return true;
  return Boolean(editor.pendingNotes && editor.pendingNotes.map(note => note.text).join('\n') === content);
}

// Compare normalized, JSON-shaped request fields without retaining a second
// serialized copy of every mask, data URL and attachment in the retry key.
function sameFields(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' ||
      Array.isArray(a) !== Array.isArray(b)) return false;
  // JSON omits undefined object values (for example a cleared count).
  const keys = Object.keys(a).filter(k => a[k] !== undefined);
  return keys.length === Object.keys(b).filter(k => b[k] !== undefined).length &&
    keys.every(k => Object.hasOwn(b, k) && sameFields(a[k], b[k]));
}

export function matchesRetry(saved, content, attachments, imageTask, teamPlan, fromEditor) {
  if (!saved || saved.content !== content || !sameFields(saved.attachments, attachments) ||
      !sameFields(saved.teamPlan, teamPlan)) return false;
  // Compare fields as sent and normalized by validateImageTask. Omitted
  // auto count is distinct from an explicit 1. Local UI ids are not billed.
  const asShown = image => {
    if (!image) return null;
    const action = fromEditor ? 'auto' : image.action;
    return {
      action,
      count:image.count == null ? (action === 'auto' ? undefined : 1) : Number(image.count),
      references:(image.references || []).map(({attachmentId,role,crop})=>({attachmentId,role,crop:crop || undefined})),
      detail:['high','original'].includes(image.detail) ? image.detail : 'auto',
      ocr:image.ocr === true, inspect:image.inspect === true, separately:image.separately === true,
      mask:image.mask || undefined, maskSourceId:image.mask ? image.maskSourceId : undefined, retryOf:image.retryOf?.slice(0,128),
    };
  };
  return sameFields(asShown(saved.imageTask), asShown(imageTask));
}
