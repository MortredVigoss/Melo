import { taskProgressResult, taskProgressPresentation, countMissed } from './taskEvaluation.js';
import { resolveReplyLocale } from './locale.js';
import { runtimeMessage, stopReasonText } from './runtimeMessages.js';
import { STUCK_REASONS } from './limitDelivery.js';
import { toolEffect } from './toolEffects.js';
import { startGoal, goalSnapshot, goalText, goalRecord } from './goal.js';
import { PAGE_WINDOW_CHARS } from './pageWindow.js';
import { effectBinding } from './evidence.js';
import { operationReceipt, notAdmitted } from './operationResults.js';

// Observable completion, separate from transport success and tool ok. Hosts
// supply actual receipts; model-authored claims are never verification inputs.
function url(value) {
  const text = String(value || '').trim();
  return /^https?:\/\/[^\s/@]+(?:[/?#][^\s]*)?$/iu.test(text) && text.length <= 4000 ? text : '';
}

/**
 * How a turn ended, for its record. `outcome` says whether the user got what the turn could give; `goalState`
 * says what stands behind it, from the receipts of the tools. Neither is a judgement of the answer's words:
 * the Agent that did the work says that it is finished (goal.js).
 */
export function completionReceipt(input = {}) {
  return receiptWithRecord(input, goalRecord(input.task, input.observations));
}
function receiptWithRecord({ goal = '', kind = 'answer', reply = '', observations = [], terminalReason = '', verifiedActions = [], task }, record) {
  const ids = rows => [...new Set(rows.map(row => row.id).filter(id => typeof id === 'string' && id.length <= 256))].slice(0, 64);
  const base = { version: 1, kind, outcome: 'blocked', goalState: 'unverified', reason: '', evidenceIds: [], completedSteps: new Set(record.succeeded.map(row => String(row.id).split(':source:')[0])).size, ...(task ? { task } : {}) };
  if (Object.values(record.effects).some(Boolean) && (record.partly || record.unsuccessful || record.uncertain ||
      record.changes.some(row=>row.receipt))) base.effects = record.effects;
  const written = !!String(reply).trim(), some = record.succeeded.length || record.partly ? 'partial' : 'blocked';
  const undone = record.unperformed || record.partly || record.uncertain || record.unsuccessful || record.tried && !record.succeeded.length;
  // The user named a number, and fewer were found.
  const short = !task?.evaluation?.stale && countMissed(task?.evaluation?.summary);
  if (terminalReason === 'LIMIT_DELIVERED' && written) return { ...base, outcome: task?.answerWritten && !undone && !short ? 'completed' : 'partial', reason: 'LIMIT_DELIVERED', limitReason: task?.limitReason || 'ROUND_LIMIT', evidenceIds: ids(record.reads) };
  if (terminalReason === 'CANCELLED') return { ...base, outcome: 'cancelled', reason: terminalReason };
  if (/BUDGET|DEADLINE|ROUND_LIMIT|TOKEN_LIMIT/u.test(terminalReason)) return { ...base, outcome: 'budget_exhausted', reason: terminalReason };
  if (terminalReason) return { ...base, outcome: some, reason: terminalReason };
  if (!written) return { ...base, outcome: some, reason: 'NO_FINAL_ANSWER' };
  // The turn asked the user something. What it did before is on record; the task goes on with the answer.
  if (task?.reason === 'USER_QUESTION') return { ...base, outcome: 'needs_user', reason: 'USER_QUESTION', evidenceIds: ids([...record.reads, ...record.changes]) };
  if (record.uncertain || record.partly) return { ...base, outcome: 'partial',
    reason: record.uncertain ? 'ACTION_OUTCOME_UNKNOWN' : 'ACTIONS_PARTLY_RECORDED', evidenceIds: ids(record.changes) };
  // The host checked the finish on the device itself.
  if (task?.decision === 'complete' && task.nativeProof) return { ...base, outcome: 'completed', goalState: 'supported', reason: 'GOAL_DELIVERY_SUPPORTED', evidenceIds: ids((task.requirements || []).flatMap(row => row.evidenceIds || []).map(id => ({ id }))) };
  const seen = (Array.isArray(verifiedActions) ? verifiedActions : []).filter(row => row?.type === 'device-visible-facts' && row.checked === true && row.goal === (task ? goalText(task) : goal) && row.evidenceId);
  if (seen.length) return { ...base, outcome: 'completed', goalState: 'verified', reason: 'VERIFIED_TERMINAL_STATE', evidenceIds: ids(seen.map(row => ({ id: row.evidenceId }))) };
  if (undone) return { ...base, outcome: 'partial', reason: record.unperformed ? 'REQUESTED_ACTION_NOT_PERFORMED' :
    record.unsuccessful && record.succeeded.length ? 'ACTION_UNSUCCESSFUL' : 'NO_TOOL_SUCCEEDED' };
  const delivered = { ...base, outcome: 'completed', evidenceIds: ids([...record.reads, ...record.changes]) };
  if (short) return { ...delivered, outcome: 'partial', reason: 'COUNT_NOT_REACHED' };
  if (task?.independentReview?.doubts?.length) return { ...delivered, reason: 'INDEPENDENT_REVIEW_DOUBTS' };
  if (task?.openClaim) return { ...delivered, reason: 'OPEN_CLAIM' };
  if (task?.independentReview?.status === 'unavailable') return { ...delivered, reason: 'INDEPENDENT_REVIEW_UNAVAILABLE' };
  if (task?.independentReview?.status === 'done') return { ...delivered, goalState: 'supported', reason: 'INDEPENDENT_REVIEW_PASSED' };
  if (record.changes.length) return { ...delivered, goalState: 'supported', reason: 'ACTIONS_RECORDED' };
  if (record.reads.length) return { ...delivered, goalState: 'supported', reason: 'SOURCES_READ' };
  // Written from what a search showed, without opening a page: nothing was needed only when nothing was looked
  // up. The row of a tool that looks something up says how much was read of it.
  return { ...delivered, goalState: observations.some(row => row?.ok === true && (row.type === 'source' || row.reading)) ? 'unverified' : 'not_applicable', reason: 'ANSWER_DELIVERED' };
}

// Tool-specific adapters pass actual bodies, never a formatted search answer
// (which may contain an echoed query). These bounded rows are ephemeral; only
// the final receipt and evidence IDs may be persisted.
export const SOURCE_TEXT_CHARS = PAGE_WINDOW_CHARS + 200;
export function completionObservation({ id, name, ok, executed, output = '', data = {}, sources = [], arguments: args = {}, declaration = {}, receipt: operationInfo, code, preflight = false, deduplicated = false } = {}) {
  const effect = toolEffect(name, args, declaration);
  const effects = ['phone_action', 'phone_workflow', 'run_workflow'].includes(name) && Array.isArray(data.applied_effects) ? JSON.stringify(data.applied_effects).slice(0, 2400) : '';
  const native = ['phone_action', 'phone_workflow', 'run_workflow', 'phone_use'].includes(name);
  const receipt = native ? Object.fromEntries(['status', 'verification', 'run_id', 'screen_id', 'package_name', 'action', 'code', 'error', 'media_playback', 'native_completion', 'completion_scope', 'pending_root_acceptance'].filter(key => data[key] != null).map(key => [key, data[key]])) : null;
  if (receipt && data.verification === 'visible_facts' && args.visible_text) receipt.checked_claim = { expected_package: args.expected_package, visible_text: args.visible_text };
  if (receipt && Array.isArray(data.nodes)) receipt.observed_texts = [...new Set(data.nodes.flatMap(row => [row.text, row.description]).filter(value => typeof value === 'string' && value.trim()))].slice(0, 64).map(value => value.slice(0, 300));
  const prefix = (receipt ? `Native receipt: ${JSON.stringify(receipt).slice(0, 6000)}\n` : '') + (effects ? `Cumulative native applied effects (not proof of the whole task): ${effects}\n` : '');
  const rows = [{ id: String(id || '').slice(0, 256), name, type: 'tool', effect, ok: ok === true, executed: executed === true, output: prefix + String(output || data.text || '').slice(0, Math.max(0, (native ? 8000 : 4000) - prefix.length)) }];
  // Only the local reducer can attest to the exact request fingerprint.
  // Never take duplicate proof from a tool's own output or error code.
  if (deduplicated === true && !ok && !executed) rows[0].deduplicated = true;
  if (native) rows[0].nativeAction = args.action;
  if (native && args.action === 'finish' && data.native_completion && typeof data.native_completion === 'object' && !Array.isArray(data.native_completion)) rows[0].nativeCompletion = data.native_completion;
  if (effect === 'write' || effect === 'unknown') {
    if (notAdmitted(code,ok,executed)) rows[0].notAdmitted = true;
    const operation = operationReceipt(rows[0],operationInfo);
    if (operation) rows[0].receipt = operation;
    // Host-only resolution failure. Neither a tool payload nor an error
    // string can claim that a real write was never attempted.
    if (preflight === true && ok === false && executed === false && operation?.outcome === 'refused' &&
        !operation.replayed) rows[0].preflight = true;
    if (!ok || !executed) {
      const requested = effectBinding(name,args);
      if (requested?.target) rows[0].requested = requested;
    }
  }
  if (executed !== true && !rows[0].receipt?.replayed) return rows;
  const batch = name === 'file_delete' || name === 'file_restore';
  const binding = effect === 'write' && (ok === true || batch) && effectBinding(name, args, data);
  if (binding) rows[0].binding = binding;
  if (ok !== true) return rows;
  let page = data;
  if (name === 'open_url') {
    try { page = JSON.parse(output); } catch { page = {}; }
  }
  const pageRead = name === 'fetch_url' || name === 'open_url';
  const reads = pageRead
    ? [{ url: page?.url || page?.finalUrl, text: page?.text, reading: page?.reading || 'extracted' }]
    : (name === 'web_search' || name?.startsWith('mcp:')) && Array.isArray(sources) ? sources : [];
  for (const [index, source] of reads.slice(0, 16).entries()) {
    if (typeof source?.url !== 'string' || !url(source.url)) continue;
    // What kind of source this is and how much of its text was kept are
    // separate facts (2026-11-07 review): cutting a long text marks it
    // truncated and turns only a read page into a partial read. A provider
    // answer, snippet or other non-page text of any length never becomes one.
    // A source row keeps one whole page window (plus the reader's continuation line).
    // At 16 000 characters the last fifth of a full desktop window was invisible to the
    // completion check, which then reported facts read there as missing (2026-11-10).
    const body = source.text || source.content;
    const text = typeof body === 'string' ? body : '';
    const truncated = text.length > SOURCE_TEXT_CHARS;
    let kind = source.reading ?? 'extracted';
    // A bare resource link may explicitly be a snippet. Preserve that
    // provenance while denying empty rows any positive reading status.
    if (!text.slice(0, SOURCE_TEXT_CHARS).trim() && ['provider','extracted','partial'].includes(kind)) kind = 'unread';
    else if (kind === 'extracted' && (truncated || (pageRead ? page.truncated : source.truncated))) kind = 'partial';
    else if (!['extracted','partial','snippet','unread','metadata','blocked','unavailable'].includes(kind) &&
        (pageRead || kind !== 'provider')) kind = 'unknown';
    rows.push({ id: `${rows[0].id}:source:${index}`, type: 'source', ok: true, executed: true,
      url: source.url, text: text.slice(0, SOURCE_TEXT_CHARS), reading: kind, ...(truncated ? { truncated: true } : {}), ...(source.opened === true ? { opened: true } : {}) });
  }
  // A page is recorded once. The row of the tool that read it names its source row instead of carrying the
  // first part of the same text again: whoever read the record got every page twice (2026-12-26).
  if (pageRead) {
    rows[0].reading = rows[1]?.reading || 'unread';
    if (rows[1]?.text) Object.assign(rows[0], { source: rows[1].id, output: '' });
  }
  // Ordinary search results mix query echoes and previews. Cite the
  // individual page. A verified hosted answer can retain its provider
  // receipt only when every supplied source has that same attribution.
  else if (name === 'web_search' || reads.length) {
    const providerAnswer = name === 'web_search' && reads.length > 0 &&
      rows.length === reads.length + 1 && rows.slice(1).every(row => row.reading === 'provider');
    rows[0].reading = providerAnswer ? 'provider' : 'metadata';
  }
  return rows;
}

/** What the turn turned out to be, from what its tools did. */
export function completionKind({ observations = [], task } = {}) {
  return kindForRecord(goalRecord(task, observations));
}
function kindForRecord(record) {
  const research = record.reads.length > 0, action = record.changes.length > 0 || record.unperformed;
  return research ? (action ? 'research-action' : 'research') : action ? 'action' : 'answer';
}

export function completionResult(input = {}) {
  const record = goalRecord(input.task, input.observations);
  const receipt = receiptWithRecord({ ...input, kind: input.kind || kindForRecord(record) }, record);
  return { ...receipt, summary: completionSummary(receipt, input.goal, input.locale) };
}

// Host-owned receipts, not the lead's prose, determine team delivery. Only
// each member's final attempt counts; earlier attempts remain in history.
export function teamCompletion({ locale, goal = '', reply = '', members = [], accepted = true, cancelled = false, budgetExceeded = false } = {}) {
  const latest = [...new Map(members.map(row => [row.id, row])).values()];
  const delivered = latest.length > 0 && accepted && latest.every(row => row.ok && row.status === 'completed' && row.completion?.outcome === 'completed');
  const outcome = cancelled ? 'cancelled' : budgetExceeded ? 'budget_exhausted' : delivered && reply.trim() ? 'completed' : 'partial';
  const requirements = latest.map(row => ({ text: String(row.id).slice(0, 200), status: row.ok && row.status === 'completed' && row.completion?.outcome === 'completed' ? 'met' : 'missing', evidenceIds: row.completion?.evidenceIds || [] }));
  return { version: 1, kind: 'answer', outcome, goalState: outcome === 'completed' ? 'supported' : 'unverified', reason: outcome === 'completed' ? 'TEAM_DELIVERIES_SUMMARIZED' : 'TEAM_DELIVERY_INCOMPLETE', evidenceIds: [...new Set(requirements.flatMap(row => row.evidenceIds))], completedSteps: requirements.filter(row => row.status === 'met').length,
    task: { ...goalSnapshot(startGoal(goal)), decision: outcome === 'completed' ? 'complete' : 'partial', requirements },
    summary: runtimeMessage(outcome === 'completed' ? 'teamDone' : 'teamPartial', locale || resolveReplyLocale({text:goal})) };
}

export function completionSummary(receipt, text = '', locale) {
  const language = locale || resolveReplyLocale({ text });
  if (receipt?.task?.evaluation?.contract) {
    const ledger = taskProgressResult(receipt.task.evaluation), label = completionSummary({ ...receipt, task: { ...receipt.task, evaluation: undefined } },text,language);
    return ledger.summary?.discovered ? label + ' · ' + taskProgressPresentation(ledger,language).output.split('\n')[0] : label;
  }
  const message = key => runtimeMessage(key, language);
  const label = receipt?.outcome === 'unverified' ? message('deliveryUnverified') : message(['completed','partial','blocked','needs_user','cancelled','budget_exhausted','unverified'].includes(receipt?.outcome) ? receipt.outcome : 'unknown');
  if (receipt?.reason === 'LIMIT_DELIVERED') return label + ' · ' + (STUCK_REASONS.includes(receipt.limitReason) ? stopReasonText(receipt.limitReason, language) : message(receipt.limitReason === 'ROUND_LIMIT' ? 'deliveryRounds' : 'deliveryBudget'));
  const summaries = { ANSWER_DELIVERED: 'delivered', SOURCES_READ: 'sourcesRead', ACTIONS_RECORDED: 'actionsRecorded', GOAL_DELIVERY_SUPPORTED: 'supported', INDEPENDENT_REVIEW_PASSED: 'reviewPassed', VERIFIED_TERMINAL_STATE: 'verified' };
  if (receipt?.outcome === 'completed' && summaries[receipt.reason]) return message(summaries[receipt.reason]);
  const why = { REQUESTED_ACTION_NOT_PERFORMED: 'actionNotPerformed', NO_TOOL_SUCCEEDED: 'noToolSucceeded',
    ACTION_UNSUCCESSFUL: 'actionUnsuccessful', ACTIONS_PARTLY_RECORDED: 'actionPartial', ACTION_OUTCOME_UNKNOWN: 'actionUncertain',
    OPEN_CLAIM: 'openPoint', INDEPENDENT_REVIEW_DOUBTS: 'doubtsNoted', INDEPENDENT_REVIEW_UNAVAILABLE: 'reviewMissing' }[receipt?.reason];
  return why ? label + ' · ' + message(why) : label;
}
