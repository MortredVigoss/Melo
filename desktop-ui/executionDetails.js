import { formatNumber, formatUsageCost } from './format.js';
import { escapeHtml } from './i18n.js';
export { renderExecutionTiming } from './executionTiming.js';
import { t, ui, currentLanguage, runtimeCompletionText } from './i18n.js';
// Names of stages and calls, reason codes and refused calls in the interface language (agent audit 2026-11-10).
import { stageName as runtimeStageName, stageOutput as runtimeStageOutput, toolName, callOutcome } from './executionText.js';
const amount = value => Number.isSafeInteger(value) && value >= 0 ? formatNumber(value) : null;
const seconds = value => amount(value) === null ? null : `${(value / 1000).toFixed(2)} s`;
export function executionApiLine(op) {
  const api = op.api;
  if (!api) return '';
  const usage = api.usage || {};
  return [api.reportedModel || op.model,
    amount(usage.input) !== null ? t('输入 {amount}', { amount: amount(usage.input) }) : '',
    amount(usage.output) !== null ? t('输出 {amount} token', { amount: amount(usage.output) }) : '',
    seconds(api.durationMs) ? t('耗时 {seconds}', { seconds: seconds(api.durationMs) }) : '',
    !api.usage ? t("用量未返回") : '',
  ].filter(Boolean).join(' · ');
}
function renderApi(op) {
  const a = op.api;
  if (!a) return '';
  const rows = [
    [t("请求模型"), op.model], [t("返回模型"), a.reportedModel], [t("API 协议"), a.transport], [t("响应编号"), a.responseId],
    [t("服务最后状态"), a.responseStatus], [t("结束原因"), a.finishReason],
    [t("请求耗时（本机）"), seconds(a.durationMs)], [t("首个事件（本机）"), seconds(a.firstEventMs)], [t("首段正文（本机）"), seconds(a.firstTextMs)],
    [t("输入 token"), amount(a.usage?.input)], [t("输出 token"), amount(a.usage?.output)], [t("总 token（服务）"), amount(a.usage?.total)],
    [t("缓存命中 token"), amount(a.usage?.cached)], [t("缓存写入 token"), amount(a.usage?.cacheWrite)], [t("推理 token（输出内）"), amount(a.usage?.reasoning)],
    [t("返回字符"), amount(a.outputCharacters)], [t("公开摘要段数"), amount(a.summaryParts)],
  ].filter(([, value]) => value !== null && value !== undefined && value !== '');
  return ui`<section class="execution-api-detail" aria-label="API 返回数据"><p>${a.simulated ? t("模拟响应数据") : t("API 返回与本机计时")}${a.usage ? '' : ' · '+t('用量未返回')}${a.summaryTruncated ? ' · '+t('摘要较长，保留前 24,000 字符') : ''}</p><dl>${rows.map(([key, value]) => ui`<div><dt>${escapeHtml(key)}</dt><dd>${escapeHtml(value)}</dd></div>`).join('')}</dl></section>`;
}
export function renderExecutionSignal(scene) {
  const stages = scene?.pipeline || [];
  const model = stages.filter(stage => stage.api && stage.channel !== 'reasoning-summary').at(-1);
  const summary = stages.filter(stage => stage.channel === 'reasoning-summary' && (!model || stage.id === `${model.id}:summary`)).at(-1);
  const latest = summary || model;
  if (!latest) return '';
  return ui`<button class="execution-signal" data-execution-action="inspect" data-operation="${escapeHtml(latest.id)}" aria-label="查看最新 API 记录"><b>${summary ? t("公开推理摘要") : t("API 返回记录")} · ${scene.status === 'running' ? t("本轮实时记录") : t("历史回看")}</b><span>${escapeHtml(summary?.output?.slice(-240) || runtimeStageOutput(model) || t("等待服务返回"))}</span><small>${escapeHtml(executionApiLine(model || latest))} · 点击展开</small></button>`;
}
export function renderReasoningRecords(scene, statusNames) {
  const stages = (scene?.pipeline || []).filter(stage => stage.channel === 'reasoning-summary');
  if (!stages.length) return '';
  stages.push(...(scene?.operations || []).filter(op => op.module === 'compute'));
  return ui`<div class="execution-reasoning-records" aria-label="公开推理摘要记录">${stages.map(stage => ui`<button data-execution-action="inspect" data-operation="${escapeHtml(stage.id)}"><b>${escapeHtml(stage.expression || runtimeStageName(stage, currentLanguage()))} · ${escapeHtml(statusNames[stage.status] || stage.status)}</b><p>${escapeHtml(stage.result || runtimeStageOutput(stage) || t("等待返回"))}</p><small>${escapeHtml(executionApiLine(stage))} · 展开详情</small></button>`).join('')}</div>`;
}

// Work only with the redacted operation receipt. No second read of the working
// tree: a later modification must not rewrite an earlier run's preview.
// A final newline terminates a line and must not count as an extra addition.
const asLines = text => text.match(/[^\n]*\n|[^\n]+$/g) || [];
function changedLines(before, after) {
  const a = asLines(before), b = asLines(after);
  let head = 0, endA = a.length, endB = b.length;
  while (head < endA && head < endB && a[head] === b[head]) head++;
  while (endA > head && endB > head && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const m = endA - head, n = endB - head;
  const entries = [];
  let removed = 0, added = 0;
  // Bound the table even on thousands of newlines in a short receipt.
  const coarse = m * n > 250000;
  const table = coarse ? null : new Uint16Array((m + 1) * (n + 1));
  const at = (i, j) => i * (n + 1) + j;
  if (table) for (let i = m - 1; i >= 0; --i) for (let j = n - 1; j >= 0; --j) {
    table[at(i,j)] = a[head+i] === b[head+j] ? table[at(i+1,j+1)] + 1
      : Math.max(table[at(i+1,j)], table[at(i,j+1)]);
  }
  const row = (mark, left, right, line) => entries.push({mark, left, right, line});
  for (let i = Math.max(0, head - 2); i < head; i++) row(' ',i+1,i+1,a[i]);
  let i = 0, j = 0;
  while (i < m || j < n) {
    if (!coarse && i < m && j < n && a[head+i] === b[head+j]) {
      row(' ',head+i+1,head+j+1,a[head+i]); i++; j++;
    } else if (i < m && (coarse || j === n || table[at(i+1,j)] >= table[at(i,j+1)])) {
      row('-',head+i+1,'',a[head+i++]); removed++;
    } else {
      row('+','',head+j+1,b[head+j++]); added++;
    }
  }
  for (let k = 0; k < 2 && endA+k < a.length; k++) row(' ',endA+k+1,endB+k+1,a[endA+k]);
  return { entries, added, removed, coarse };
}

function diffRow(mark, left, right, line) {
  const kind = mark === '+' ? 'is-add' : mark === '-' ? 'is-remove' : 'is-context';
  return '<span class="change-line ' + kind + '"><i>' + left + '</i><i>' + right +
    '</i><b>' + mark + '</b><code>' + escapeHtml(line.replace(/\r?\n$/, '')) + '</code></span>';
}

export function renderCodeChange(change, requestedPage = 0) {
  if (!change) return '';
  const before = String(change.before ?? ''), after = String(change.after ?? '');
  const fragment = change.kind === 'replacement';
  const kind = fragment ? t('实际替换片段') : change.kind === 'created' ? t('新建文件') : t('文件覆盖');
  const note = change.truncated ? t('长内容已截断') : '';
  const { entries, added, removed, coarse } = changedLines(before, after);
  const caption = [kind, fragment ? t('片段行号') : '', note, coarse ? t('大段替换') : ''].filter(Boolean).join(' · ');
  const count = Math.max(1, Math.ceil(entries.length / PAGE_LINES));
  const page = Math.max(0, Math.min(Math.trunc(Number(requestedPage)) || 0, count - 1));
  const rows = entries.slice(page * PAGE_LINES, (page + 1) * PAGE_LINES);
  const preview = added || removed
    ? rows.map(row => diffRow(row.mark,row.left,row.right,row.line)).join('')
    : '<span class="no-diff">' + escapeHtml(t('可见片段无差异')) + '</span>';
  return '<section class="code-change"><div class="change-caption"><span>' + escapeHtml(caption) +
    '</span><span class="is-add">+' + added + '</span><span class="is-remove">−' + removed +
    '</span></div>' + pageButtons('change', page, count) +
    '<div class="change-scroll" tabindex="0"><div class="change-lines">' + preview +
    '</div></div></section>';
}

const PAGE_LINES = 160;
function pageButtons(kind, page, count) {
  const button = (label, index, disabled) => '<button type="button" class="small-button" data-' + kind + '-page="' +
    index + '"' + (disabled ? ' disabled' : '') + '>' + escapeHtml(label) + '</button>';
  return count > 1 ? '<div class="patch-page">' + button(t('上一页'), page-1, page===0) +
    '<span>' + (page+1) + ' / ' + count + '</span>' + button(t('下一页'), page+1, page===count-1) + '</div>' : '';
}

// Diff headers and SQL comments can both start with '--- '. Inside a
// unified hunk the prefix is always a change, including '--- comment'.
export function renderPatchLines(patch, requestedPage = 0) {
  const lines = String(patch || '—').split('\n');
  const count = Math.ceil(lines.length / PAGE_LINES);
  const page = Math.max(0, Math.min(Number(requestedPage) || 0, count - 1));
  const start = page * PAGE_LINES;
  const rows = [];
  let hunk = false;
  for (let i = 0; i < Math.min(start + PAGE_LINES, lines.length); i++) {
    const line = lines[i];
    if (line.startsWith('diff --git ')) hunk = false;
    if (line.startsWith('@@ ')) hunk = true;
    if (i < start) continue;
    const header = !hunk && ((line.startsWith('--- ') && lines[i+1]?.startsWith('+++ ')) ||
      (line.startsWith('+++ ') && lines[i-1]?.startsWith('--- ')));
    const content = !header && /^[+-]/.test(line);
    rows.push(diffRow(content ? line[0] : ' ', '', '', content ? line.slice(1) : line));
  }
  const navigation = pageButtons('patch', page, count);
  return navigation + '<div class="change-scroll" tabindex="0"><div class="change-lines">' + rows.join('') + '</div></div>';
}

// A path can have multiple independent edits. Expand by run and operation,
// never by the path, and never show a planned or failed edit as applied.
function hasAppliedChange(op) {
  return op.change && ['completed', 'succeeded', 'done'].includes(op.status);
}

export function appliedEdits(scene) {
  return (scene?.operations || []).filter(hasAppliedChange);
}

export function renderFileRecord(runId, op) {
  const label = op.change.kind === 'created' ? '新建文件' : '修改文件';
  return '<details class="file-record" data-change-run="' + escapeHtml(runId) +
    '" data-change-id="' + escapeHtml(op.id) + '"><summary><span>' + escapeHtml(t(label)) +
    '</span><b>' + escapeHtml(op.change.path) +
    '</b></summary><div class="change-host" data-execution-owned="true"></div></details>';
}

export function renderChangeList(scene) {
  const edits = appliedEdits(scene);
  if (!edits.length) return '';
  const files = new Set(edits.map(op => op.change.path));
  return '<details class="change-record"><summary><span>' + escapeHtml(t('执行详情')) +
    '</span><span class="live-count">' + escapeHtml(t('改动文件')) + ' · ' + files.size +
    '</span></summary><div class="activity-body">' +
    edits.map(op => renderFileRecord(scene.runId, op)).join('') + '</div></details>';
}

export function renderExecutionDetail(op, status, runId) {
  // v1 portable scenes carry the handoff in output, preserving old readers.
  if(!op.handoff&&typeof op.output==='string')try{const h=JSON.parse(op.output);if(h&&typeof h.subtask==='string'&&typeof h.conclusion==='string'&&Array.isArray(h.evidence)&&Array.isArray(h.changedFiles)&&Array.isArray(h.unfinished))op={...op,handoff:h};}catch{}
  const file = hasAppliedChange(op) ? renderFileRecord(runId, op) : '';
  const summary = op.channel === 'reasoning-summary';
  const output = ui`<pre class="execution-detail-output">${escapeHtml(runtimeStageOutput(op) || t("尚未返回输出"))}</pre>`;
  return ui`<button data-execution-action="close-inspector">关闭详情</button><strong>${escapeHtml(runtimeStageName(op))} · ${escapeHtml(status)}</strong>
    ${op.handoff ? ui`<section><strong>成员交接记录</strong><p>${escapeHtml(op.agentId)} · ${escapeHtml(op.handoff.status)}</p>${op.handoff.completion?.summary ? `<p>${escapeHtml(runtimeCompletionText(op.handoff.completion))}</p>` : ''}<pre>${escapeHtml(op.handoff.conclusion)}</pre><p>证据与来源</p><pre>${escapeHtml((op.handoff.evidence||[]).join('\n'))}</pre><p>改动文件</p><pre>${escapeHtml((op.handoff.changedFiles||[]).join('\n'))}</pre><p>未完成事项</p><pre>${escapeHtml((op.handoff.unfinished||[]).join('\n'))}</pre><p>${op.handoff.usage?.unknown ? t('用量未完整报告') : `${op.handoff.usage?.input??0} + ${op.handoff.usage?.output??0} tokens`} · ${escapeHtml(formatUsageCost(op.handoff.usage))}</p></section>` : ''}
    ${summary ? ui`<p>模型公开推理摘要 · 服务实际返回的概述</p>${output}` : ''}
    ${renderApi(op)}
    ${op.verification ? ui`<p>${escapeHtml(t(op.verification))} · ${op.exitCode == null ? t("尚无正常退出码") : t('退出码 {code}', { code: op.exitCode })}；请结合实际输出核对检查范围。</p>` : ''}
    <pre>${escapeHtml(op.command || op.input || '')}</pre>
    ${file}
    ${summary ? '' : output}`;
}

// One line per recorded event. A call the host refused or never started says
// so; before, it read "failed" like a tool that broke, and names and states
// were the record's own identifiers in every language.
const EVENT_KINDS = { turn: '本轮', model: '模型请求', terminal: '结束' };
const EVENT_STATES = { queued: '排队', waiting: '等待许可', running: '执行中', completed: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断', unknown: '未知' };
export function sessionEventLine(event) {
  const name = event.kind === 'tool' ? toolName(event.name) : t(EVENT_KINDS[event.kind] || event.kind);
  const refused = callOutcome({ errorCode: event.code, status: event.status });
  const state = refused || (event.resultState === 'not_executed' ? t('没有执行') : t(EVENT_STATES[event.status] || event.status));
  return `${name} · ${state}${event.resultState === 'unknown' ? ` · ${t('结果未知，请先核对再继续')}` : ''}`;
}
export function renderSessionEvents(events = []) {
  if (!events.length) return '';
  return ui`<details class="execution-delivery-details execution-session-events"><summary>执行记录</summary>${events.map(event => `<p data-session-event-id="${escapeHtml(event.eventId)}"><b>${escapeHtml(sessionEventLine(event))}</b><br><small>${escapeHtml(event.eventId)}</small></p>`).join('')}</details>`;
}
