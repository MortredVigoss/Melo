import { taskProgressResult, taskProgressPresentation } from './taskEvaluation.js';
import { AGENT_LOOP_CONTRACT } from './loopContract.js';
import { resolveReplyLocale } from './locale.js';
import { runtimeMessage } from './runtimeMessages.js';
import { planRequest } from './search.js';
import { toolEffect } from './toolEffects.js';
import { startGoal, goalSnapshot, goalEffectIds, CHECK_WITHOUT_VERDICT } from './goal.js';
import { PAGE_WINDOW_CHARS } from './pageWindow.js';
import { supportsRequirement, effectBinding, effectsCovered, fileEffectsSatisfied } from './evidence.js';

// Observable completion, separate from transport success and tool ok. Hosts
// supply actual receipts; model-authored claims are never verification inputs.
const words = value => String(value || '').toLowerCase().replace(/https?:\/\/\S+/gu, ' ');
const stopWords = new Set('the and for from with that this please find search research read about tell give show compare current latest into then sources source what which where how summarize me my a an in of to is are on can you could would should recommendations recommend'.split(' '));
const stopHan = new Set(['帮我', '请帮', '推荐', '搜索', '查找', '查询', '一下', '来源', '资料', '网页', '详细', '整理', '对比', '然后', '导航', '现在']);
function terms(value) {
  const text = words(value);
  const latin = (text.match(/[a-z0-9]{2,}/gu) || []).filter(word => !stopWords.has(word));
  const han = (text.match(/[\u3400-\u9fff]+/gu) || []).flatMap(word => [...word].slice(0, -1).map((_, i) => word.slice(i, i + 2))).filter(word => !stopHan.has(word));
  return [...new Set([...latin, ...han])].slice(0, 40);
}
function url(value) {
  const text = String(value || '').trim();
  return /^https?:\/\/[^\s/@]+(?:[/?#][^\s]*)?$/iu.test(text) && text.length <= 4000 ? text : '';
}
function relevant(source, goal) {
  const keys = terms(goal), content = words(source.text);
  // This is a conservative provenance gate, not a factual or semantic judge.
  // The query echoed by a tool and its URL/title are deliberately excluded.
  const matched = keys.filter(key => content.includes(key));
  return keys.length > 0 && matched.length / keys.length >= 0.5;
}

// One receipt policy for normal and budget-limited reviews. A checked
// explanation can be complete without a tool. A single successful step
// cannot outweigh a remaining gap or a missing external receipt.
function checkedRequirements(task, rows, goal) {
  const requirements = task?.requirements || [];
  const evidenceIds = [...new Set(requirements.flatMap(row => row.evidenceIds || []))];
  if (task?.decision !== 'complete' || !requirements.length) return { supported: false, evidenceIds };
  const byId = new Map(rows.map(row => [row.id, row]));
  const effects = goalEffectIds(goal, rows);
  const external = row => !['response', 'context', 'constraint'].includes(row.kind);
  const conversational = ['answer', 'feedback', 'clarification'].includes(task.turnKind);
  const supported = (conversational || requirements.some(external)) && requirements.every(row => {
    if (row.status !== 'met') return false;
    const ids = row.evidenceIds || [];
    if (!external(row)) return ids.every(id => byId.has(id));
    return ids.length > 0 && ids.every(id => supportsRequirement(byId.get(id), 'external_fact'));
  }) && effectsCovered(requirements, effects, rows, goal);
  return { supported, evidenceIds };
}

export function completionReceipt({ goal = '', kind = 'answer', reply = '', citations = [], observations = [], terminalReason = '', verifiedActions = [], task } = {}) {
  // The checked speech act outranks a lexical route hint in persisted records.
  if (['answer', 'feedback', 'clarification'].includes(task?.turnKind)) kind = 'answer';
  // So does a check that judged the answer self-contained: without this, a question that merely
  // contains a device or file verb ("操作系统是什么？", "How do I open a file in Python?") was planned
  // as a phone or file action, and its checked answer was recorded and shown as blocked (2026-11-10).
  if (task?.decision === 'deliver' && task.reason === 'SELF_CONTAINED_ANSWER') kind = 'answer';
  const rows = Array.isArray(observations) ? observations.slice(0, AGENT_LOOP_CONTRACT.guardLimits.completionObservations) : [];
  const performed = rows.filter(row => row?.ok === true && row.executed === true);
  const base = { version: 1, kind, outcome: 'blocked', goalState: 'unverified', reason: '', evidenceIds: [], completedSteps: new Set(performed.map(row => String(row.id).split(':source:')[0])).size, ...(task ? { task } : {}) };
  if (terminalReason === 'LIMIT_DELIVERED' && String(reply).trim()) {
    const { supported, evidenceIds } = checkedRequirements(task, rows, goal);
    const selfContained = task?.decision === 'deliver' && !performed.length && fileEffectsSatisfied(goal, rows);
    return { ...base, outcome: task?.deliveryCheck === 'unverified' ? 'unverified' : supported || selfContained ? 'completed' : 'partial',
      goalState: supported && task.deliveryCheck !== 'unverified' ? 'supported' : 'unverified', reason: 'LIMIT_DELIVERED', limitReason: task?.limitReason || 'ROUND_LIMIT', evidenceIds };
  }
  if (terminalReason === 'CANCELLED') return { ...base, outcome: 'cancelled', reason: terminalReason };
  if (/BUDGET|DEADLINE|ROUND_LIMIT|TOKEN_LIMIT/u.test(terminalReason)) return { ...base, outcome: 'budget_exhausted', reason: terminalReason };
  if (terminalReason) return { ...base, outcome: performed.length ? 'partial' : 'blocked', reason: terminalReason };
  if (!String(reply).trim()) return { ...base, outcome: performed.length ? 'partial' : 'blocked', reason: 'NO_FINAL_ANSWER' };
  if (task?.decision && task.decision !== 'deliver') {
    const { supported, evidenceIds } = checkedRequirements(task, rows, goal);
    // The answer was delivered and its check gave no verdict (the request failed, the verdict could not be
    // read, the content was too long to check). That is "unverified", the outcome a limit delivery already
    // uses for the same situation. It used to be recorded as blocked, or partial once any tool had run.
    const unchecked = !supported && task.decision === 'partial' && CHECK_WITHOUT_VERDICT.test(task.reason || '');
    return { ...base, outcome: supported ? 'completed' : task.decision === 'needs_user' ? 'needs_user' : unchecked ? 'unverified' : performed.length ? 'partial' : 'blocked', goalState: supported ? 'supported' : 'unverified', reason: supported ? 'GOAL_DELIVERY_SUPPORTED' : task.decision === 'complete' ? 'GOAL_COVERAGE_MISSING' : task.reason || 'GOAL_COVERAGE_MISSING', evidenceIds };
  }
  if (!fileEffectsSatisfied(goal, rows)) {
    return { ...base, outcome: performed.length ? 'partial' : 'blocked', reason: 'GOAL_TERMINAL_EVIDENCE_MISSING' };
  }
  if (task?.decision === 'deliver' && kind === 'research' && !performed.length) return { ...base, outcome: 'completed', goalState: 'unverified', reason: 'ANSWERED_WITHOUT_SOURCES' };
  if (kind === 'answer') return { ...base, outcome: 'completed', goalState: 'not_applicable', reason: 'ANSWER_DELIVERED' };
  const needsResearch = kind === 'research' || kind === 'research-action';
  const needsAction = kind === 'action' || kind === 'research-action';
  if (!needsResearch && !needsAction) return { ...base, outcome: performed.length ? 'partial' : 'blocked', reason: 'COMPLETION_CONTRACT_UNKNOWN' };
  let sources = [];
  if (needsResearch) {
    // Which pages the goal asks for by address. An address written into running text has no reliable
    // end: Chinese text follows it without a space ("看看https://a.b/c讲了什么"), a sentence ends right
    // after it ("Read https://a.b/report!"), and an address may itself end in such a character or contain
    // Chinese ("https://zh.wikipedia.org/wiki/墨尔本"). Cutting the text into addresses got one of these
    // wrong whichever way it cut: up to the next space lost the first, stopping at Chinese text and
    // stripping final punctuation lost the last two (2026-11-10 pre-push review). So the question is
    // asked the other way round: is the address of a page that was read written in the text? It is when
    // one of its spellings stands there and what follows it, up to the next space or non-ASCII character,
    // is at most a fragment or closing punctuation. A longer address therefore never matches its prefix.
    const spellings = address => {
      const forms = new Set([address, address.split('#')[0]]);
      for (const form of [...forms]) try { const plain = decodeURI(form); forms.add(plain); forms.add(encodeURI(plain)); } catch { /* not percent-encoded text */ }
      for (const form of [...forms]) if (form.endsWith('/')) forms.add(form.slice(0, -1));
      return [...forms].map(form => form.toLowerCase());
    };
    const written = (text, address) => {
      const hay = String(text || '').toLowerCase();
      return spellings(address).some(form => {
        for (let at = hay.indexOf(form); at >= 0; at = hay.indexOf(form, at + 1)) {
          if (/^(?:#[!-~]*|\/?[.,;:!?'")\]}>]*)$/u.test(/^[!-~]*/u.exec(hay.slice(at + form.length))[0])) return true;
        }
        return false;
      });
    };
    const asksForPages = /https?:\/\/[^\s<>"]/iu.test(String(goal));
    const listed = (Array.isArray(citations) ? citations : []).map(row => url(typeof row === 'string' ? row : row?.url || row?.sourceUrl || row?.src)).filter(Boolean).flatMap(spellings);
    const cited = row => written(reply, row.url) || spellings(row.url).some(form => listed.includes(form));
    sources = rows.filter(row => row?.ok === true && row.executed === true && row.type === 'source' && typeof row.id === 'string' && row.id.length > 0 && url(row.url) &&
      ['extracted', 'partial'].includes(row.reading) && String(row.text || '').trim().length >= 40).filter(row => {
      const requested = asksForPages && written(goal, row.url);
      return (!asksForPages || requested) && (requested || relevant(row, goal) || cited(row));
    });
    if (!sources.length) return { ...base, outcome: performed.length ? 'partial' : 'blocked', reason: 'RELEVANT_READ_SOURCE_MISSING' };
  }
  let actions = [];
  if (needsAction) {
    // Only the device adapter's independently checked visible-facts receipt is
    // supported initially. Arbitrary MCP/tool metadata cannot certify a goal.
    actions = (Array.isArray(verifiedActions) ? verifiedActions : []).filter(row => row?.type === 'device-visible-facts' &&
      row.checked === true && row.goal === goal && typeof row.evidenceId === 'string' && row.evidenceId.length > 0);
    if (!actions.length) return { ...base, outcome: performed.length || sources.length ? 'partial' : 'blocked', reason: 'GOAL_TERMINAL_EVIDENCE_MISSING', evidenceIds: sources.map(row => row.id).filter(Boolean) };
  }
  return { ...base, outcome: 'completed', goalState: needsAction ? 'verified' : 'supported', reason: needsAction ? 'VERIFIED_TERMINAL_STATE' : 'RELEVANT_SOURCES_READ',
    evidenceIds: [...new Set([...sources.map(row => row.id), ...actions.map(row => row.evidenceId)].filter(id => typeof id === 'string' && id.length <= 256))] };
}

// Tool-specific adapters pass actual bodies, never a formatted search answer
// (which may contain an echoed query). These bounded rows are ephemeral; only
// the final receipt and evidence IDs may be persisted.
export const SOURCE_TEXT_CHARS = PAGE_WINDOW_CHARS + 200;
export function completionObservation({ id, name, ok, executed, output = '', data = {}, sources = [], arguments: args = {}, declaration = {} } = {}) {
  const effect = toolEffect(name, args, declaration);
  const effects = ['phone_action', 'phone_workflow'].includes(name) && Array.isArray(data.applied_effects) ? JSON.stringify(data.applied_effects).slice(0, 2400) : '';
  const native = ['phone_action', 'phone_workflow', 'phone_use'].includes(name);
  const receipt = native ? Object.fromEntries(['status', 'verification', 'run_id', 'screen_id', 'package_name', 'action', 'code', 'error', 'media_playback', 'native_completion', 'completion_scope', 'pending_root_acceptance'].filter(key => data[key] != null).map(key => [key, data[key]])) : null;
  if (receipt && data.verification === 'visible_facts' && args.visible_text) receipt.checked_claim = { expected_package: args.expected_package, visible_text: args.visible_text };
  if (receipt && Array.isArray(data.nodes)) receipt.observed_texts = [...new Set(data.nodes.flatMap(row => [row.text, row.description]).filter(value => typeof value === 'string' && value.trim()))].slice(0, 64).map(value => value.slice(0, 300));
  const prefix = (receipt ? `Native receipt: ${JSON.stringify(receipt).slice(0, 6000)}\n` : '') + (effects ? `Cumulative native applied effects (not proof of the whole task): ${effects}\n` : '');
  const rows = [{ id: String(id || '').slice(0, 256), name, type: 'tool', effect, ok: ok === true, executed: executed === true, output: prefix + String(output || data.text || '').slice(0, Math.max(0, (native ? 8000 : 4000) - prefix.length)) }];
  if (native) rows[0].nativeAction = args.action;
  if (native && args.action === 'finish' && data.native_completion && typeof data.native_completion === 'object' && !Array.isArray(data.native_completion)) rows[0].nativeCompletion = data.native_completion;
  if (executed !== true) return rows;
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
      url: source.url, text: text.slice(0, SOURCE_TEXT_CHARS), reading: kind, ...(truncated ? { truncated: true } : {}) });
  }
  // A page tool ID is an alias for its own source, never a second proof
  // with a stronger reading status. No valid URL/body means no reading.
  if (pageRead) rows[0].reading = rows[1]?.reading || 'unread';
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

export function completionKind({ goal = '', plan, observations = [] } = {}) {
  const names = ['web_search', 'fetch_url', 'phone_use'];
  const intent = plan || planRequest({ text: goal, capabilities: { executors: names, grants: names }, config: {} });
  const research = !!intent.research || /search|fetch-url|social-link/u.test(intent.route || '') || /SEARCH|FETCH/u.test(intent.reason || '') ||
    observations.some(row => row.type === 'source' || ['web_search', 'fetch_url', 'open_url'].includes(row.name));
  const action = intent.route === 'phone' || intent.research?.navigate === true || intent.reason === 'PHONE_UNAVAILABLE' ||
    observations.some(row => row.type === 'tool' && row.executed !== false && !['read', 'compute'].includes(row.effect || toolEffect(row.name))) ||
    /(?:创建|修改|删除|保存|写入|移动).{0,20}(?:文件|目录)|(?:发送|发出).{0,16}(?:邮件|消息)|\b(?:create|edit|delete|save|move|write)\b.{0,30}\b(?:file|directory|folder)\b|\bsend\b.{0,20}\b(?:email|message)\b/iu.test(goal);
  return research ? (action ? 'research-action' : 'research') : action ? 'action' : 'answer';
}

export function completionResult(input = {}) {
  const receipt = completionReceipt({ ...input, kind: input.kind || completionKind(input) });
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
    const summary = taskProgressPresentation(taskProgressResult(receipt.task.evaluation),language).output.split('\n')[0];
    return completionSummary({ ...receipt, task: { ...receipt.task, evaluation: undefined } },text,language) + ' · ' + summary;
  }
  const message = key => runtimeMessage(key, language);
  const label = receipt?.outcome === 'unverified' ? message('deliveryUnverified') : message(['completed','partial','blocked','needs_user','cancelled','budget_exhausted','unverified'].includes(receipt?.outcome) ? receipt.outcome : 'unknown');
  if (receipt?.reason === 'LIMIT_DELIVERED') return label + ' · ' + message(receipt.limitReason === 'ROUND_LIMIT' ? 'deliveryRounds' : 'deliveryBudget');
  if (receipt?.goalState === 'not_applicable') return message('delivered');
  if (receipt?.reason === 'ANSWERED_WITHOUT_SOURCES') return message('unsourced');
  if (receipt?.reason === 'GOAL_CHECK_BUDGET') return message('checkBudget');
  if (['GOAL_CHECK_TRUNCATED','GOAL_CHECK_CONTEXT'].includes(receipt?.reason)) return message('checkScope');
  if (['GOAL_CHECK_UNAVAILABLE','GOAL_CHECK_INVALID','GOAL_EVIDENCE_INVALID'].includes(receipt?.reason)) return message('checkUnavailable');
  if (receipt?.reason === 'GOAL_DELIVERY_SUPPORTED') return message('supported');
  if (receipt?.task?.explanation) return label + ' · ' + receipt.task.explanation.slice(0,240);
  if (receipt?.goalState === 'supported') return message('sourcesRead');
  return label + ' · ' + message(receipt?.goalState === 'verified' ? 'verified' : 'unverified');
}
