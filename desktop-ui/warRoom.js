// Shared, read-only desktop and mobile task workspace.
import { escapeHtml, t, runtimeCompletionText } from './i18n.js';
// Names of stages and calls, reason codes, refused calls and member hand-offs in the interface language (agent audit 2026-11-10).
import { stageName, stageOutput, callStatus, memberState } from './executionText.js';
import { EXECUTION_MODULES, sceneFinished } from '/shared/executionScene.js';
import { sceneMembers, sceneEvaluation, sceneGoalReview, sceneStageRail, sceneLog, sceneResources, sceneHasBoard, MEMBER_ROLE_MODULE } from '/shared/executionBoard.js';
import { regionSummary, deliveryGate, goalGate, deliveryStatus, fieldCoverage, traceList } from '/shared/warRoom.js';

import { createTaskMap } from './taskMap.js';
import { createGoldGalaxy } from './taskSpaceOrbit.js';
// The delivery check of a task without a contract (review 2026-11-07).
const decisionName = decision => ({ complete: t('核验通过'), deliver: t('直接回答'), continue: t('继续补证'), needs_user: t('等你补充'), partial: t('部分满足') })[decision] || decision || '';
const requirementKindName = kind => ({ response: t('回答'), context: t('上下文'), constraint: t('条件'), external_fact: t('外部事实'), external_effect: t('外部操作') })[kind] || kind;
const requirementStateName = status => ({ met: t('已满足'), missing: t('缺失'), unavailable: t('无法获取') })[status] || status;
const reviewReason = code => ({ GOAL_DELIVERY_SUPPORTED: t('每项要求都有证据'), SELF_CONTAINED_ANSWER: t('不需要外部证据的回答'), INDEPENDENT_REVIEW_PASSED: t('独立复核通过'), INDEPENDENT_REVIEW_UNAVAILABLE: t('没能独立复核'), INDEPENDENT_REVIEW_DOUBTS: t('复核有不同意见，已附在回答后'), INDEPENDENT_REVIEW_RETURNED: t('复核提出疑点，退回修改'), GOAL_COVERAGE_MISSING: t('有要求缺少证据'),
  GOAL_INCOMPLETE: t('还有要求没完成'), GOAL_CORRECTION_LIMIT: t('补证次数已用完'), GOAL_NO_NEXT_STEP: t('没有可做的下一步'), GOAL_NEEDS_USER: t('需要你提供信息'),
  GOAL_CHECK_INVALID: t('核验结果无效'), GOAL_EVIDENCE_INVALID: t('核验引用了无效证据'), GOAL_CHECK_UNAVAILABLE: t('核验没有返回结果'), GOAL_UNAVAILABLE: t('核验未能完成') })[code] || code || '';
const heatState = status => ({ met: 'verified', unavailable: 'failed' })[status] || 'missing';
const shortText = (text, max) => text.length > max ? `${text.slice(0, max - 1)}…` : text;
// A radar over three or more shares (0–1); fewer axes draw none.
const radarSvg = shares => {
  if (shares.length < 3) return '';
  const pt = (i, k) => { const a = -Math.PI / 2 + i * 2 * Math.PI / shares.length; return [70 + Math.cos(a) * 34 * k, 46 + Math.sin(a) * 34 * k]; };
  const poly = ks => ks.map((k, i) => pt(i, k).map(v => v.toFixed(1)).join(',')).join(' ');
  return `<svg class="war-radar" viewBox="0 0 140 92" aria-hidden="true"><polygon class="grid" points="${poly(shares.map(() => 1))}"/><polygon class="grid" points="${poly(shares.map(() => .5))}"/><polygon class="value" points="${poly(shares.map(v => Math.max(.05, v)))}"/></svg>`;
};
const roleName = role => ({ research: t('检索成员'), social: t('社交检索成员'), lookup: t('资料读取成员'), calculate: t('计算成员'), execute: t('执行成员'), review: t('复核成员'), lead: t('主 Agent') })[role] || t('内部成员');
const verbName = verb => ({ dispatch: t('分派'), handoff: t('交接'), search: t('检索'), read: t('读取'), lookup: t('查询'), compute: t('计算'), write: t('写入'), call: t('调用'),
  approval: t('审批'), evaluate: t('评估'), review: t('核验'), stop: t('停止'), deliver: t('交付') })[verb] || verb;
const phaseName = key => ({ contract: t('合同'), dispatch: t('分派'), approval: t('审批'), evaluate: t('评估'), review: t('核验'), deliver: t('交付') })[key] || key;
const statusText = status => ({ running: t('进行中'), waiting: t('等待'), queued: t('排队'), completed: t('完成'), failed: t('未通过'), cancelled: t('已取消'), interrupted: t('已中断') })[status] || status || '';
// How a run ended, from its completion receipt (see deliveryStatus): the short
// word for the rail and the log, and the gate's state line.
const endName = state => ({ 'delivered-verified': t('交付'), delivered: t('交付'), 'delivered-unverified': t('交付'), partial: t('部分交付'), 'needs-user': t('待补充'),
  budget: t('预算用尽'), blocked: t('未完成'), cancelled: t('已取消'), failed: t('失败'), interrupted: t('中断'), ended: t('结束') })[state] || t('结束');
const deliveryText = (state, nextBatch) => ({ continue: nextBatch ? t('继续检索 · 下一批 {count}', { count: nextBatch }) : t('继续检索'), ready: t('可进入核验'), checking: t('核验中'),
  'check-failed': t('核验未通过 · 继续补证'), 'delivered-verified': t('已核验 · 已交付'), delivered: t('已交付'), 'delivered-unverified': t('已交付 · 未核验'),
  partial: t('部分完成 · 未全部交付'), 'needs-user': t('等待你的补充'), budget: t('预算用尽 · 未完成交付'), blocked: t('未能完成交付'), cancelled: t('任务已取消'),
  failed: t('任务失败'), interrupted: t('任务已中断'), ended: t('已结束 · 没有完成回执') })[state] || '';
const tierName = tier => ({ primary: t('主推'), alternative: t('备选'), eligible: t('合格'), pending: t('待补'), excluded: t('排除') })[tier] || tier;
const fieldName = field => ({ name: t('名称'), startsAt: t('时间'), place: t('地点'), participation: t('参与方式'), model: t('型号'), region: t('地区'), price: t('价格'), currency: t('币种'), availability: t('在售') })[field] || String(field).slice(0, 8);
const regionName = id => t(EXECUTION_MODULES.find(m => m.id === id)?.name || id);
const num = value => new Intl.NumberFormat().format(Number(value) || 0);
const clock = ms => { if (!Number.isFinite(ms)) return '--:--'; const s = Math.floor(ms / 1000); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const tokens = value => value >= 10000 ? `${(value / 1000).toFixed(value >= 100000 ? 0 : 1)}k` : num(value);
// No response reported usage yet: the count is unknown, not zero.
const tokenCount = res => res.usageRecords ? tokens(res.inputTokens) : '—';
const offset = (scene, at) => { const a = Date.parse(scene?.startedAt), b = Date.parse(at); return Number.isFinite(a) && Number.isFinite(b) ? Math.max(0, b - a) : null; };
const dot = (role, module) => `<i class="war-dot" data-role="${escapeHtml(role || 'lead')}" data-module="${escapeHtml(module || MEMBER_ROLE_MODULE[role] || '')}"></i>`;
const trace = (key, inner, label = '') => `<button type="button" class="war-num" data-war-trace="${escapeHtml(key)}"${label ? ` aria-label="${escapeHtml(label)}"` : ''}>${inner}</button>`;
const empty = text => `<p class="war-empty">${escapeHtml(text)}</p>`;
export function createWarRoom({ onClose, onInteract, onRegionChange, recordDetail, regionExtra, traceExtra } = {}) {
  const root = document.createElement('section');
  root.className = 'war-room'; root.id = 'execution-war-room'; root.hidden = true;
  root.setAttribute('role', 'dialog'); root.setAttribute('aria-modal', document.querySelector('.reading-shell') ? 'false' : 'true'); root.setAttribute('aria-label', t('任务空间'));
  root.innerHTML = `<header class="war-top"><div class="war-brand"><b>${escapeHtml(t('任务空间'))}</b><span class="war-now" role="status"></span></div>
    <div class="war-controls"><span class="war-history"></span><button type="button" class="war-voice" data-action="toggle-tts-autoplay">${escapeHtml(t('朗读设置'))}</button><button type="button" class="war-close" data-war-close>${escapeHtml(t('回到对话'))}</button></div></header>
    <main class="war-content">
    <section class="task-map" hidden>
      <header><h2></h2><button type="button" data-zoom="-0.1" aria-label="${escapeHtml(t('缩小'))}">−</button><button type="button" data-map-reset>100%</button><button type="button" data-zoom="0.1" aria-label="${escapeHtml(t('放大'))}">+</button></header>
      <div class="task-surface"><div class="task-labels"></div></div>
      <div class="task-track" hidden><button type="button" data-map-play>▶</button><span>${escapeHtml(t('任务回放'))}</span><input type="range" min="0" step="1" aria-label="${escapeHtml(t('任务回放'))}"><output></output></div>
    </section><section class="war-stage" tabindex="-1">
    <div class="war-portrait" aria-hidden="true"><img alt=""><canvas></canvas></div>
    <div class="war-actions"><p class="war-kicker">${escapeHtml(t('最近步骤'))}</p><h2 class="war-goal"></h2><ol class="war-recent"></ol></div>
    <article class="war-result" hidden><p class="war-kicker">${escapeHtml(t('最终总结'))}</p><h2></h2><p class="war-answer"></p><ul class="war-gaps"></ul><div class="war-result-links"></div></article></section>
    <section class="war-band" aria-label="${escapeHtml(t('任务面板'))}"></section>
    <ol class="war-rail" aria-label="${escapeHtml(t('已发生的阶段'))}"></ol><footer class="war-status"></footer></main>`;
  document.body.append(root);
  const $ = selector => root.querySelector(selector);
  const band = $('.war-band'), stage = $('.war-stage'), card = $('.war-portrait');
  let scene = null, ctx = {}, opened = false, orbit = null, detail = null, mode = '', keepDetail = null;
  let following = true, unread = 0;
  const cells = new Map();
  const taskMap = createTaskMap($('.task-map'), EXECUTION_MODULES, {
    clock,
    inspect(id, ids) { onInteract?.(); showDetail({type:'region',id,ids:new Set(ids)}); },
    onReplay() { onInteract?.(); if (detail?.ids) showDetail(null); },
  });

  function cell(id, wide = false) {
    let c = cells.get(id);
    if (!c) {
      const el = document.createElement('article'); el.className = 'war-cell'; el.dataset.cell = id; if (wide) el.dataset.wide = 'true';
      el.innerHTML = `<header><h3></h3><span class="war-meta"></span></header><div class="war-body"></div>`;
      c = { el, title: el.querySelector('h3'), meta: el.querySelector('.war-meta'), body: el.querySelector('.war-body'), html: null, list: null, rows: new Map() }; cells.set(id, c);
    }
    return c;
  }
  const head = (c, title, meta = '') => {
    if (c.title.textContent !== title) c.title.textContent = title;
    // DOM serialization normalizes attributes. Compare the original markup so
    // an unchanged scene keeps the same controls, including keyboard focus.
    if (c.metaHtml === meta) return;
    c.meta.innerHTML = meta;
    c.metaHtml = meta;
    c.meta.title = c.meta.textContent;
  };
  const fill = (c, html) => { if (c.html === html) return; const top = c.body.scrollTop; c.body.innerHTML = html; c.html = html; c.list = null; c.rows.clear(); c.body.scrollTop = top; };
  function layout() {
    // A task checked without any assignment (review 2026-11-07) keeps regions
    // and resources and adds its delivery check: no empty assignment panel.
    const board = sceneHasBoard(scene), checked = !board && sceneGoalReview(scene).checks > 0;
    const wanted = detail ? ['log', 'detail'] : board ? ['log', 'dispatch', 'gate', 'heat', 'coverage', 'contract', 'regions'] : checked ? ['log', 'regions', 'resources', 'gate', 'contract'] : ['log', 'regions', 'resources'];
    const key = `${detail ? 'detail' : board ? 'board' : checked ? 'checked' : 'plain'}`;
    cell('log').el.dataset.wide = String(key === 'plain');
    if (key === mode && wanted.every(id => cells.get(id)?.el.parentNode === band)) return;
    mode = key; band.dataset.mode = key; band.replaceChildren(...wanted.map(id => cell(id).el));
  }
  // The record behind a log or trace row.
  const recordOf = id => (scene?.pipeline || []).find(item => item.id === id) || (scene?.operations || []).find(item => item.id === id) || null;
  // A check, stop or delivery row is its stage's output: localized, with a reason code spelled out.
  const rowDetail = row => { if (row.stage) return stageOutput(row.stage); const stage = ['review', 'stop', 'deliver'].includes(row.verb) && row.id !== 'scene:finish' ? recordOf(row.id) : null; return stage ? stageOutput(stage) : row.detail; };
  function updateLatest() {
    const button = cell('log').el.querySelector('[data-war-latest]');
    if (button) { button.hidden = !unread; button.textContent = t('{count} 条新记录', {count: unread}); }
  }
  function attachLog() {
    const c = cell('log');
    c.body.addEventListener('scroll', () => {
      following = c.body.scrollHeight - c.body.scrollTop - c.body.clientHeight < 6;
      if (following && unread) { unread = 0; updateLatest(); }
    });
    const button = document.createElement('button');
    button.type = 'button'; button.hidden = true; button.dataset.warLatest = '';
    c.el.querySelector('header').append(button);
    button.addEventListener('click', () => { following = true; unread = 0; c.body.scrollTop = c.body.scrollHeight; updateLatest(); });
  }
  function renderLog(rows) {
    const c = cell('log');
    // Without a run the resource ledger alone says zero; the log and the status line stay quiet.
    head(c, t('执行日志'), scene ? trace('calls', escapeHtml(t('{count} 次工具调用', { count: (scene.operations || []).length }))) : '');
    if (!rows.length) { fill(c, empty(t('任务发生时，每一步都会记在这里'))); return; }
    if (!c.list) { c.body.innerHTML = '<ol class="war-log"></ol>'; c.html = null; c.list = c.body.firstChild; c.rows.clear(); }
    const keys = new Set(); let prev = null;
    let added = 0;
    for (const row of rows) {
      const key = row.verb === 'handoff' || row.verb === 'dispatch' ? `${row.verb}:${row.id}` : ['search', 'read', 'lookup', 'compute', 'write', 'call'].includes(row.verb) ? `op:${row.id}` : `${row.verb}:${row.id}`;
      keys.add(key);
      const actor = row.actor?.role === 'lead' ? (ctx.leadName || t('主 Agent')) : `${roleName(row.actor?.role)}${row.actor?.index ? ' #' + row.actor.index : ''}`;
      const text = row.verb === 'evaluate' && row.summary ? t('发现 {found} · 合格 {qualified} · 主推 {primary}', { found: row.summary.discovered ?? 0, qualified: row.summary.verified ?? 0, primary: row.summary.recommended ?? 0 }) : row.verb === 'dispatch' && row.target ? `→ ${roleName(row.target.role)} #${row.target.index} · ${row.detail}` : row.verb === 'deliver' && row.outcome ? (scene.completion?.summary ? runtimeCompletionText(scene.completion) : statusText(row.status)) : rowDetail(row);
      const html = `<button type="button" ${row.id === 'scene:finish' ? 'data-war-result' : `data-war-record="${escapeHtml(row.id)}"`}><time>${clock(row.offsetMs)}</time><b>${escapeHtml(row.id === 'scene:finish' ? endName(deliveryStatus(scene)) : row.stage ? stageName(row.stage) : verbName(row.verb))}</b><span>${dot(row.actor?.role, row.actor?.role === 'lead' ? '' : undefined)}${escapeHtml(actor)}</span><em>${escapeHtml(String(text || '').slice(0, 200))}</em></button>`;
      let li = c.rows.get(key);
      if (!li) {
        li = document.createElement('li'); li.dataset.rowKey = key; li.dataset.verb = row.verb; li.innerHTML = html; li.dataset.html = html;
        c.rows.set(key, li); added++;
      } else if (li.dataset.html !== html) { li.innerHTML = html; li.dataset.html = html; }
      if (li !== (prev ? prev.nextElementSibling : c.list.firstElementChild)) c.list.insertBefore(li, prev ? prev.nextElementSibling : c.list.firstElementChild);
      li.dataset.status = row.status || '';
      prev = li;
    }
    for (const [key, li] of c.rows) if (!keys.has(key)) { li.remove(); c.rows.delete(key); }
    if (following) c.body.scrollTop = c.body.scrollHeight;
    else unread += added;
    updateLatest();
  }
  function renderDispatch() {
    const c = cell('dispatch'), members = sceneMembers(scene);
    head(c, t('分派'), escapeHtml(t('{count} 次 · {running} 进行中', { count: members.length, running: members.filter(m => m.running).length })));
    fill(c, members.length ? `<ol class="war-dispatch">${members.map(m => `<li data-running="${m.running}"><div class="war-dispatch-head">${dot(m.role)}${escapeHtml(roleName(m.role))} #${m.index}<small>${escapeHtml(memberState(m, statusText(m.status)))}</small></div><p>${escapeHtml(m.running ? m.task : m.report || m.task)}</p><div class="war-ticks">${(scene.operations || []).filter(op => m.operations.includes(op.id)).map(op => `<i data-status="${escapeHtml(op.status)}"></i>`).join('')}${trace(`member:${m.index}`, escapeHtml(m.rounds ? t('已调用 {count} 次（成员最多做 {rounds} 轮）', { count: m.calls, rounds: m.rounds }) : t('{count} 次调用', { count: m.calls })))}</div></li>`).join('')}</ol>` : empty(t('主 Agent 还没有分派成员')));
  }
  function renderGate(snapshot) {
    const c = cell('gate'), gate = deliveryGate(snapshot);
    if (!gate) { renderReviewGate(c, snapshot); return; }
    head(c, t('交付闸门'), escapeHtml(t('四项都满足才核验')));
    const arc = i => { const a0 = Math.PI * (1.25 - i * .5) - .08, a1 = Math.PI * (1.25 - (i + 1) * .5) + .08; const p = a => [48 + 36 * Math.cos(a), 48 - 36 * Math.sin(a)].map(v => v.toFixed(1)).join(' '); return `M${p(a0)} A36 36 0 0 1 ${p(a1)}`; };
    const names = { count: t('数量'), primary: t('主推'), coverage: t('覆盖'), gaps: t('缺口') };
    const status = deliveryStatus(scene, snapshot), state = deliveryText(status, gate.nextBatch);
    fill(c, `<div class="war-gate" data-open="${gate.open}"><svg viewBox="0 0 96 96" role="img" aria-label="${escapeHtml(t('满足 {met} / 4 项', { met: gate.met }))}">${gate.rows.map((r, i) => `<path class="war-arc" data-met="${r.met}" d="${arc(i)}"/>`).join('')}<text x="48" y="54" text-anchor="middle">${gate.met}/4</text></svg><ul>${gate.rows.map(r => `<li data-met="${r.met}"><span>${escapeHtml(names[r.key])}</span>${trace(`gate:${r.key}`, `${escapeHtml(r.value)}${r.met ? ' ✓' : ''}`)}</li>`).join('')}</ul></div><p class="war-gate-state" data-state="${escapeHtml(status)}">${escapeHtml(state)}</p>`);
  }
  // No contract (a single fact, a calculation, an action): the gate is the
  // delivery check itself, one arc per requirement it judged (review 2026-11-07).
  function renderReviewGate(c, snapshot) {
    const goal = sceneGoalReview(scene), gate = goalGate(goal);
    head(c, t('交付闸门'), goal.checks ? escapeHtml(t('每项有证据才交付')) : '');
    if (!goal.checks) { fill(c, empty(t('建立任务合同或完成核验后出现'))); return; }
    const status = sceneFinished(scene) ? deliveryStatus(scene, snapshot) : goal.last?.status === 'running' ? 'checking' : goal.last?.status === 'failed' ? 'check-failed' : 'ready';
    const stateLine = `<p class="war-gate-state" data-state="${escapeHtml(status)}">${escapeHtml(deliveryText(status, null))}</p>`;
    if (!gate) {
      // Checked before reviews were kept: each check's outcome, nothing more.
      fill(c, `<div class="war-gate" data-open="${goal.last?.status === 'completed'}"><ul>${goal.history.map((row, i) => `<li data-met="${row.status === 'completed'}"><span>${escapeHtml(t('第 {count} 次核验', { count: i + 1 }))}</span>${trace('review:checks', escapeHtml(statusText(row.status)))}</li>`).join('')}</ul></div>${stateLine}`);
      return;
    }
    const n = Math.max(1, gate.rows.length), gap = n > 6 ? .03 : .06, span = 2 / n;
    const arc = i => { const a0 = Math.PI * (1.25 - i * span) - gap, a1 = Math.PI * (1.25 - (i + 1) * span) + gap; const p = a => [48 + 36 * Math.cos(a), 48 - 36 * Math.sin(a)].map(v => v.toFixed(1)).join(' '); return `M${p(a0)} A36 36 0 ${a0 - a1 > Math.PI ? 1 : 0} 1 ${p(a1)}`; };
    const rows = [
      { label: t('满足'), key: 'review:met', value: `${gate.met} / ${gate.total}`, met: gate.met === gate.total },
      { label: t('缺失'), key: 'review:missing', value: String(gate.missing), met: gate.missing === 0 },
      ...(gate.unavailable ? [{ label: t('无法获取'), key: 'review:unavailable', value: String(gate.unavailable), met: false }] : []),
      { label: t('证据'), key: 'review:requirements', value: String(gate.evidence), met: gate.evidence > 0 },
      { label: t('核验'), key: 'review:checks', value: t('{count} 次', { count: gate.checks }), met: gate.open },
    ];
    fill(c, `<div class="war-gate" data-open="${gate.open}"><svg viewBox="0 0 96 96" role="img" aria-label="${escapeHtml(t('满足 {met} / {count} 项要求', { met: gate.met, count: gate.total }))}">${gate.rows.map((r, i) => `<path class="war-arc" data-met="${r.met}" d="${arc(i)}"/>`).join('')}<text x="48" y="54" text-anchor="middle">${gate.met}/${gate.total}</text></svg><ul>${rows.map(r => `<li data-met="${r.met}"><span>${escapeHtml(r.label)}</span>${trace(r.key, `${escapeHtml(r.value)}${r.met ? ' ✓' : ''}`)}</li>`).join('')}</ul></div>${stateLine}<p class="war-omitted">${escapeHtml([decisionName(gate.decision), reviewReason(gate.reason)].filter(Boolean).join(' · '))}</p>`);
  }
  function renderReviewHeat(c, goal) {
    head(c, t('证据热力'), goal.review ? escapeHtml(t('要求 × 状态与证据')) : '');
    if (!goal.review) { fill(c, empty(t('这条记录没有逐项核验数据'))); return; }
    const review = goal.review, tally = goal.tally;
    const rows = review.requirements.map((row, i) => `<tr data-row-key="${escapeHtml('req:' + i)}"><th><button type="button" data-war-trace="${escapeHtml('review:req-' + i)}" title="${escapeHtml(`${row.text} · ${requirementKindName(row.kind)} · ${requirementStateName(row.status)}`)}">${escapeHtml(row.text)}</button></th><td data-s="${heatState(row.status)}" title="${escapeHtml(requirementStateName(row.status))}"></td><td data-s="${row.evidenceIds.length ? 'verified' : 'missing'}" title="${escapeHtml(t('{count} 条证据', { count: row.evidenceIds.length }))}"></td></tr>`).join('');
    fill(c, `<table class="war-heat"><thead><tr><th></th><th>${escapeHtml(t('状态'))}</th><th>${escapeHtml(t('证据'))}</th></tr></thead><tbody>${rows}</tbody></table>
      ${review.omitted ? `<p class="war-omitted">${escapeHtml(t('表中列出 {listed} 条，另有 {count} 条未随快照记录', { listed: review.requirements.length, count: review.omitted }))}</p>` : ''}
      <div class="war-ledger">${trace('review:requirements', `${escapeHtml(t('要求'))}<b>${tally.total}</b>`)}${trace('review:met', `${escapeHtml(t('满足'))}<b>${tally.met}</b>`)}${trace('review:missing', `${escapeHtml(t('缺失'))}<b>${tally.missing}</b>`)}${trace('review:requirements', `${escapeHtml(t('证据'))}<b>${tally.evidence}</b>`)}</div>`);
  }
  function renderReviewCoverage(c, goal) {
    head(c, t('合同覆盖'), goal.review ? escapeHtml(t('按要求类型的满足率')) : '');
    if (!goal.checks) { fill(c, empty(t('建立任务合同后出现'))); return; }
    if (!goal.review) { fill(c, empty(t('这条记录没有逐项核验数据'))); return; }
    const requirements = goal.review.requirements, kinds = [...new Set(requirements.map(row => row.kind))];
    const share = kind => { const rows = requirements.filter(row => row.kind === kind); return rows.length ? rows.filter(row => row.status === 'met').length / rows.length : 0; };
    fill(c, `${radarSvg(kinds.map(share))}<div class="war-fields">${kinds.map(kind => trace('review:requirements', `${escapeHtml(requirementKindName(kind))} <b>${Math.round(share(kind) * 100)}%</b>`)).join('')}</div><div class="war-tags">${requirements.map((row, i) => `<button type="button" data-war-trace="${escapeHtml('review:req-' + i)}" data-on="${row.status === 'met'}" title="${escapeHtml(row.text)}">${escapeHtml(shortText(row.text, 18))}${row.status === 'met' ? ' ✓' : ''}</button>`).join('')}</div>`);
  }
  function renderChecklist(c) {
    const goal = sceneGoalReview(scene), review = goal.review, none = t('这项任务没有建立合同（单一事实 / 计算 / 操作不需要）');
    head(c, t('任务合同'), goal.checks ? escapeHtml(t('没有合同 · 以核验清单为准')) : '');
    if (!goal.checks) { fill(c, empty(none)); return; }
    const mark = status => ({ met: '✓', missing: '✗', unavailable: '?' })[status] || '·';
    // [label, value, trace key]: a requirement line opens the evidence it cites.
    const lines = review
      ? [[review.independent ? t('独立复核') : t('核验'), `${t('第 {count} 次', { count: goal.checks })} · ${decisionName(review.decision)}`], ...(review.reason ? [[t('依据'), reviewReason(review.reason)]] : []),
        ...review.requirements.map((row, i) => [`${mark(row.status)} ${requirementKindName(row.kind)}`, row.text, `review:req-${i}`]), ...(review.explanation ? [[t('说明'), review.explanation]] : []),
        ...(review.correctionLimit ? [[t('补证'), `${review.corrections} / ${review.correctionLimit}`]] : [])]
      : [[t('核验'), `${t('第 {count} 次', { count: goal.checks })} · ${statusText(goal.last?.status)}`], ...(goal.last?.text ? [[t('说明'), goal.last.text]] : [])];
    fill(c, `<pre class="war-contract war-checklist">${lines.map(([a, b, key]) => key ? `<button type="button" data-war-trace="${escapeHtml(key)}"><b>${escapeHtml(a)}</b>${escapeHtml(b)}</button>` : `<span><b>${escapeHtml(a)}</b>${escapeHtml(b)}</span>`).join('')}</pre>${goal.stageId ? `<button type="button" class="war-link" data-war-record="${escapeHtml(goal.stageId)}">${escapeHtml(t('查看核验记录'))}</button>` : ''}`);
  }
  function renderHeat(snapshot) {
    const c = cell('heat');
    if (!snapshot) { const goal = sceneGoalReview(scene); if (goal.checks) { renderReviewHeat(c, goal); return; } }
    head(c, t('证据热力'), snapshot ? escapeHtml(t('候选 × 必填字段')) : '');
    if (!snapshot) { fill(c, empty(sceneEvaluation(scene).updates ? t('这条记录没有结构化评估数据') : t('还没有候选'))); return; }
    const fields = (snapshot.contract?.requiredFields || []).slice(0, 6), all = snapshot.candidates || [];
    const qualified = all.filter(r => ['primary', 'alternative', 'eligible'].includes(r.tier)), count = key => traceList(scene, key, { snapshot });
    const top = qualified.length ? Math.max(...qualified.map(r => r.total)) : null, everyone = count('candidates:all');
    const rows = all.map(r => { const key = 'cand:' + r.key; return `<tr data-row-key="${escapeHtml(key)}" data-tier="${escapeHtml(r.tier)}"><th><button type="button" data-war-trace="${escapeHtml('candidate:' + r.key)}" title="${escapeHtml(`${r.name} · ${r.total} · ${tierName(r.tier)}${r.excludeReason ? ' · ' + r.excludeReason : ''}`)}">${escapeHtml(r.name)}</button></th>${fields.map(f => `<td data-s="${escapeHtml(r.fields?.[f] || 'missing')}"></td>`).join('')}</tr>`; }).join('');
    fill(c, `<table class="war-heat"><thead><tr><th></th>${fields.map(f => `<th><button type="button" data-war-trace="${escapeHtml('field:' + f)}" title="${escapeHtml(fieldName(f))}">${escapeHtml(fieldName(f))}</button></th>`).join('')}</tr></thead><tbody>${rows || `<tr><th>${escapeHtml(t('等待主 Agent 评估…'))}</th>${fields.map(() => '<td></td>').join('')}</tr>`}</tbody></table>
      ${everyone.omitted ? `<p class="war-omitted">${escapeHtml(t('表中列出 {listed} 条，另有 {count} 条未随快照记录', { listed: all.length, count: everyone.omitted }))}</p>` : ''}
      <div class="war-ledger">${trace('candidates:all', `${escapeHtml(t('发现'))}<b>${everyone.count}</b>`)}${trace('candidates:qualified', `${escapeHtml(t('合格'))}<b>${count('candidates:qualified').count}</b>`)}${trace('candidates:excluded', `${escapeHtml(t('排除'))}<b>${count('candidates:excluded').count}</b>`)}${trace('candidates:top', `${escapeHtml(t('最高'))}<b>${top ?? '—'}</b>`)}</div>`);
  }
  function renderCoverage(snapshot) {
    const c = cell('coverage');
    if (!snapshot?.contract) { renderReviewCoverage(c, sceneGoalReview(scene)); return; }
    head(c, t('合同覆盖'), escapeHtml(t('未排除候选中已核实的占比')));
    const fields = (snapshot.contract.requiredFields || []).slice(0, 8), share = f => fieldCoverage(snapshot, f).share;
    const scope = fields.length ? fieldCoverage(snapshot, fields[0]) : null;
    const svg = radarSvg(fields.map(share));
    const outside = scope?.outside ? `<p class="war-omitted">${escapeHtml(t('按快照所带的 {count} 个未排除候选计算，另有 {outside} 个候选未随快照记录', { count: scope.total, outside: scope.outside }))}</p>` : '';
    fill(c, `${svg}${outside}<div class="war-fields">${fields.map(f => trace(`field:${f}`, `${escapeHtml(fieldName(f))} <b>${Math.round(share(f) * 100)}%</b>`)).join('')}</div><div class="war-tags">${(snapshot.contract.coverage || []).map(row => `<button type="button" data-war-trace="gate:coverage" data-on="${row.covered}">${escapeHtml(row.tag)}${row.covered ? ' ✓' : ''}</button>`).join('')}</div>`);
  }
  function renderContract(snapshot) {
    const c = cell('contract'), k = snapshot?.contract, stageId = sceneStageRail(scene).find(r => r.key === 'contract')?.stageId;
    if (!k) { renderChecklist(c); return; }
    head(c, t('任务合同'), escapeHtml(t('用户原话为准，不能下调')));
    const target = k.explicit?.value ? `${k.explicit.value} ${k.unit || ''} · “${k.explicit.quote || ''}”` : `${k.target?.minimum ?? '?'}–${k.target?.maximum ?? '?'} ${k.unit || ''}`;
    const lines = [[t('版本'), `r${k.revision} · ${k.category || ''} · ${k.mode || ''}`], [t('目标'), target], ...(k.constraints || []).slice(0, 4).map(row => [t('硬条件'), `${fieldName(row.field)} ${row.op} ${row.value}${row.quote ? ` · “${row.quote}”` : ''}`]), [t('必填'), (k.requiredFields || []).map(fieldName).join(' · ')], [t('覆盖'), (k.coverage || []).map(row => row.tag).join('  ')]];
    fill(c, `<pre class="war-contract">${lines.map(([a, b]) => `<span><b>${escapeHtml(a)}</b>${escapeHtml(b)}</span>`).join('')}</pre>${stageId ? `<button type="button" class="war-link" data-war-record="${escapeHtml(stageId)}">${escapeHtml(t('查看评估记录'))}</button>` : ''}`);
  }
  // One row per region: its button (opens the region's details) and its count (opens its records).
  function regionRows(summary) {
    return summary.map(r => `<li data-status="${escapeHtml(r.status)}"><button type="button" data-war-region="${r.id}">${dot('', r.id)}${escapeHtml(regionName(r.id))}</button>${trace(`region:${r.id}`, escapeHtml(r.calls ? t('{count} 次调用', { count: r.calls }) : r.records ? t('{count} 条记录', { count: r.records }) : t('无调用记录')))}</li>`).join('');
  }
  function renderRegions() {
    const c = cell('regions'), summary = regionSummary(scene);
    head(c, t('区域与来源'), escapeHtml(t('每次调用只算在一个区域')));
    fill(c, `<ul class="war-regions">${regionRows(summary)}</ul>${(scene?.sources || []).length ? `<p class="war-sources">${trace('sources', escapeHtml(t('{count} 条来源', { count: scene.sources.length })))}</p>` : ''}`);
  }
  function renderResources() {
    const c = cell('resources'), res = sceneResources(scene, { now: Date.now() });
    head(c, t('资源账本'), '');
    fill(c, `<dl class="war-resources"><div><dt>${escapeHtml(t('工具调用'))}</dt><dd>${trace('calls', num(res.toolCalls))}</dd></div><div><dt>${escapeHtml(t('输入 token'))}</dt><dd>${trace('tokens', tokenCount(res))}</dd></div><div><dt>${escapeHtml(t('用时'))}</dt><dd>${trace('time', `<span data-war-elapsed>${clock(res.elapsedMs)}</span>`)}</dd></div></dl>`);
  }
  // Details: a record (its execution detail), a trace (the records behind a
  // number) or a region (its calls, plus sources, results or summaries).
  function renderDetail() {
    const c = cell('detail'), back = `<button type="button" class="war-back" data-war-back>${escapeHtml(t('返回任务面板'))}</button>`;
    if (detail.type === 'record') { head(c, t('执行详情'), back); fill(c, recordDetail?.(detail.id) || empty(t('这条记录已不在当前任务里'))); return; }
    const list = traceList(scene, detail.type === 'region' ? `region:${detail.id}` : detail.key);
    if (detail.ids) {
      list.rows = list.rows.filter(row=>detail.ids.has(row.id));
      list.count = list.rows.length;
    }
    const title = detail.type === 'region' ? regionName(detail.id) : traceTitle(list);
    const count = list.kind === 'tokens' ? t('{count} 次模型请求 · 共 {tokens} token', { count: list.count, tokens: num(list.total) }) : list.kind === 'time' ? t('用时 {time}', { time: clock(list.elapsedMs) }) : t('{count} 条记录', { count: list.count });
    head(c, title, `<span class="war-count">${escapeHtml(count)}</span>${back}`);
    const omitted = list.omitted ? `<p class="war-omitted">${escapeHtml(t('另有 {count} 条未随快照记录，数量取自评估器的总数', { count: list.omitted }))}</p>` : '';
    const field = list.kind === 'field' ? `<p class="war-omitted">${escapeHtml(t('已核实 {verified} / {count}', { verified: list.verified, count: list.count }))}${list.outside ? ' · ' + escapeHtml(t('另有 {count} 个候选未随快照记录，不在此统计内', { count: list.outside })) : ''}</p>` : '';
    fill(c, `${detail.type === 'region' ? regionExtra?.(detail.id) || '' : traceExtra?.(detail.key) || ''}${field}${list.rows.length ? `<ol class="war-trace">${list.rows.map(traceRow).join('')}</ol>` : list.omitted ? '' : empty(t('没有对应的记录'))}${omitted}`);
  }
  function traceTitle(list) {
    if (list.kind === 'calls') return t('全部工具调用');
    if (list.kind === 'sources') return t('检索来源');
    if (list.kind === 'tokens') return t('模型输入 token');
    if (list.kind === 'time') return t('用时');
    if (list.kind === 'member') { const m = sceneMembers(scene).find(row => String(row.index) === list.arg); return m ? `${roleName(m.role)} #${m.index}` : t('内部成员'); }
    if (list.kind === 'candidates') return ({ all: t('全部候选'), qualified: t('合格候选'), excluded: t('排除的候选'), top: t('最高分候选') })[list.arg] || t('全部候选');
    if (list.kind === 'gate') return `${t('交付闸门')} · ${({ count: t('数量'), primary: t('主推'), coverage: t('覆盖'), gaps: t('缺口') })[list.arg] || ''}`;
    if (list.kind === 'field') return `${t('必填字段')} · ${fieldName(list.arg)}`;
    if (list.kind === 'candidate') return list.rows[0]?.name || t('候选');
    if (list.kind === 'checkpoint') return t('软检查点');
    if (list.kind === 'review') {
      const req = /^req-(\d{1,2})$/.exec(list.arg);
      if (req) return sceneGoalReview(scene).review?.requirements[Number(req[1])]?.text || t('核验要求');
      return `${t('核验')} · ${({ requirements: t('全部要求'), met: t('已满足'), missing: t('缺失'), unavailable: t('无法获取'), checks: t('核验记录') })[list.arg] || ''}`;
    }
    return t('记录');
  }
  function traceRow(row) {
    if (row.kind === 'operation' || row.kind === 'stage') {
      const who = row.actor ? (row.actor.kind === 'lead' ? ctx.leadName || t('主 Agent') : `${roleName(row.actor.role)} #${row.actor.index}`) : '';
      const record = recordOf(row.id);
      const text = row.kind === 'stage' && record ? shortText(String(stageOutput(record) || record.input || '').replace(/\s+/g, ' ').trim(), 160) : row.text;
      return `<li data-status="${escapeHtml(row.status)}"><button type="button" data-war-record="${escapeHtml(row.id)}"><time>${clock(offset(scene, row.at))}</time><b>${escapeHtml(row.kind === 'operation' ? verbName(row.verb) : record ? stageName(record) : row.name)}</b><span>${dot('', row.module)}${escapeHtml(regionName(row.module))}${who ? ' · ' + escapeHtml(who) : ''}${row.kind === 'stage' && row.tokens ? ' · ' + escapeHtml(t('{tokens} token', { tokens: num(row.tokens) })) : ''}</span><em>${escapeHtml(text)}</em><small>${escapeHtml(row.kind === 'operation' && record ? callStatus(record, statusText(row.status)) : statusText(row.status))}</small></button></li>`;
    }
    if (row.kind === 'source') return `<li><a href="${escapeHtml(row.url)}" data-external-url="${escapeHtml(row.url)}" target="_blank" rel="noopener noreferrer"><b>${escapeHtml(row.title || new URL(row.url).hostname)}</b><span>${escapeHtml(new URL(row.url).hostname)}</span><em>${escapeHtml(row.reading)}</em><small>${escapeHtml(row.cited ? t('已被最终引用') : t('未被最终引用'))}</small></a></li>`;
    if (row.kind === 'candidate') return `<li data-tier="${escapeHtml(row.tier)}"><div><b>${escapeHtml(row.name)}</b><span>${escapeHtml(tierName(row.tier))} · ${escapeHtml(t('排序分 {score}，不是概率', { score: row.total }))}</span>${row.reason ? `<em>${escapeHtml(row.reason)}</em>` : ''}<small>${Object.entries(row.fields).map(([f, s]) => `${escapeHtml(fieldName(f))} ${s === 'verified' ? '✓' : s === 'failed' ? '✗' : '·'}`).join('  ')}</small></div></li>`;
    if (row.kind === 'coverage') return `<li><div><b>${escapeHtml(row.tag)}</b><span>${escapeHtml(row.covered ? t('已覆盖') : t('未覆盖'))}</span></div></li>`;
    if (row.kind === 'gap') return `<li><div><b>${escapeHtml(row.text)}</b></div></li>`;
    // A requirement opens the evidence it cites (review:req-N), which opens each recorded call.
    if (row.kind === 'requirement') return `<li data-status="${escapeHtml(row.status === 'met' ? 'completed' : 'failed')}"><button type="button" class="war-req" data-war-trace="${escapeHtml('review:' + row.id)}"><b>${escapeHtml(row.text)}</b><span>${escapeHtml(`${requirementKindName(row.requirementKind)} · ${requirementStateName(row.status)} · ${t('{count} 条证据', { count: row.evidence })}`)}</span></button></li>`;
    if (row.kind === 'evidence') return `<li><div><b>${escapeHtml(row.text)}</b><span>${escapeHtml(t('证据编号，未对应到本次记录里的调用'))}</span></div></li>`;
    if (row.kind === 'moment') return `<li><div><b>${escapeHtml({ start: t('开始'), 'first-call': t('第一次调用'), 'last-call': t('最后一次调用返回'), finish: t('结束') }[row.label])}</b><span>${clock(row.offsetMs)}</span></div></li>`;
    if (row.kind === 'policy') return `<li><div><b>${escapeHtml({ milliseconds: t('软检查点时间'), calls: t('软检查点调用次数'), memberCalls: t('单个成员调用上限') }[row.id])}</b><span>${escapeHtml(row.id === 'milliseconds' ? clock(row.value) : num(row.value))}</span></div></li>`;
    return '';
  }
  function renderTop() {
    const rail = sceneStageRail(scene), current = rail.find(row => row.current), latest = sceneLog(scene, { limit: 1 })[0];
    const now = !scene ? t('等待任务') : sceneFinished(scene) ? (scene.completion?.summary ? runtimeCompletionText(scene.completion) : statusText(scene.status)) : latest ? [latest.actor?.role && latest.actor.role !== 'lead' ? roleName(latest.actor.role) : ctx.leadName || t('主 Agent'), current && verbName(latest.verb) === phaseName(current.key) ? '' : verbName(latest.verb), rowDetail(latest)].filter(Boolean).join(' · ') : t('等待第一条执行记录');
    const html = `<em>${String(Math.max(1, rail.findIndex(row => row.current) + 1)).padStart(2, '0')}</em>${escapeHtml(current ? phaseName(current.key) : '')}${current ? ' · ' : ''}${escapeHtml(String(now).slice(0, 160))}`;
    const el = $('.war-now'); if (el.innerHTML !== html) el.innerHTML = html;
    const railHtml = rail.map((row, i) => `<li data-phase="${row.key}" data-current="${row.current && !sceneFinished(scene)}" data-status="${escapeHtml(row.status)}"><button type="button"${row.stageId ? ` data-war-record="${escapeHtml(row.stageId)}"` : ' disabled'}><b>${String(i + 1).padStart(2, '0')}</b>${escapeHtml(row.key === 'deliver' ? (sceneFinished(scene) ? endName(deliveryStatus(scene)) : t('停止')) : phaseName(row.key))}${row.count > 1 && row.key !== 'contract' ? ` ×${row.count}` : ''}</button></li>`).join('');
    const r = $('.war-rail'); if (r.innerHTML !== railHtml) r.innerHTML = railHtml;
    const history = (ctx.history?.length > 1 ? `<select aria-label="${escapeHtml(t('选择历史任务'))}" data-execution-history>${ctx.history.map(row => `<option value="${escapeHtml(row.runId)}"${row.runId === scene?.runId ? ' selected' : ''}>${escapeHtml(row.label)}</option>`).join('')}</select>` : '')
      + (ctx.older ? `<button type="button" class="war-older" data-execution-action="older-scenes">${escapeHtml(t('更早的任务'))}</button>` : '');
    const h = $('.war-history'); if (h.innerHTML !== history) h.innerHTML = history;
  }
  function renderStatus() {
    const snapshot = sceneEvaluation(scene).snapshot, res = sceneResources(scene, { now: Date.now(), snapshot }), point = res.checkpoint;
    const html = `<span class="war-note">${escapeHtml(ctx.note || '')}</span>${!scene ? '' : `${trace('calls', escapeHtml(t('工具调用 {count}', { count: res.toolCalls })))}${trace('tokens', escapeHtml(t('输入 {tokens} token', { tokens: tokenCount(res) })))}${trace('time', `${escapeHtml(t('用时'))} <span data-war-elapsed>${clock(res.elapsedMs)}</span>`)}${point ? trace('checkpoint', escapeHtml(t('软检查点 {time} / {calls} 次', { time: clock(point.milliseconds), calls: point.calls }))) : ''}`}`;
    const el = $('.war-status'); if (el.dataset.html !== html) { el.innerHTML = html; el.dataset.html = html; }
  }
  function tick() { const res = sceneResources(scene, { now: Date.now() }); for (const el of root.querySelectorAll('[data-war-elapsed]')) el.textContent = clock(res.elapsedMs); }
  function render(next, context = {}) {
    if (next?.runId !== scene?.runId) {
      if (keepDetail !== (next?.runId ?? null)) detail = null;
      keepDetail = null; following = true; unread = 0;
      fill(cell('log'), ''); $('.war-content').scrollTop = 0;
    }
    scene = next; ctx = context;
    root.dataset.run = scene?.runId || ''; root.dataset.board = String(sceneHasBoard(scene));
    const rows = sceneLog(scene, {limit: Infinity}).reverse();
    const recorded = new Set(rows.map(row => row.id));
    for (const stage of scene?.pipeline || []) {
      // Opening a historical reply can add a display receipt days later. It remains
      // available in the record inspector and is outside the task's execution time.
      if (recorded.has(stage.id) || stage.id === 'reply:render') continue;
      const at = stage.startedAt || stage.finishedAt;
      rows.push({id: stage.id, verb: 'stage', stage, status: stage.status, at, offsetMs: offset(scene, at), actor: {role: 'lead'}});
    }
    rows.sort((a, b) => (a.id === 'scene:finish') - (b.id === 'scene:finish') || (a.offsetMs ?? -1) - (b.offsetMs ?? -1));
    taskMap.render(scene, ctx.still);
    renderTop(); layout(); renderLog(rows); renderStory(rows);
    if (detail) renderDetail();
    else if (sceneHasBoard(scene)) { const snapshot = sceneEvaluation(scene).snapshot; renderRegions(); renderDispatch(); renderGate(snapshot); renderHeat(snapshot); renderCoverage(snapshot); renderContract(snapshot); }
    else { renderRegions(); renderResources(); if (sceneGoalReview(scene).checks) { const snapshot = sceneEvaluation(scene).snapshot; renderGate(snapshot); renderContract(snapshot); } }
    renderStatus();
    if (opened && scene && !sceneFinished(scene)) { if (!ticker) ticker = setInterval(tick, 1000); }
    else { clearInterval(ticker); ticker = 0; }
  }
  function renderStory(rows) {
    $('.war-goal').textContent = scene?.query || t('等待任务');
    const recent = rows.filter(row => row.id !== 'scene:finish').slice(-3);
    const items = recent.map(row => ({id: row.id, title: row.stage ? stageName(row.stage) : verbName(row.verb), text: rowDetail(row) || statusText(row.status), time: row.offsetMs}));
    const html = items.map(item => `<li><button type="button" data-war-record="${escapeHtml(item.id)}"><b>${escapeHtml(item.title)}</b><time>${clock(item.time)}</time><span>${escapeHtml(item.text)}</span></button></li>`).join('');
    const list = $('.war-recent');
    if (list.dataset.html !== html) { list.innerHTML = html || `<li class="war-empty">${escapeHtml(t('等待第一条执行记录'))}</li>`; list.dataset.html = html; }
    const finished = sceneFinished(scene);
    const playing = String(opened && !ctx.still);
    if (card.dataset.playing !== playing) card.dataset.playing = playing;
    const result = $('.war-result'); result.hidden = !finished;
    if (!finished) return;
    result.dataset.state = deliveryStatus(scene);
    result.querySelector('h2').textContent = deliveryText(result.dataset.state) || statusText(scene.status);
    $('.war-answer').textContent = ctx.answer || (scene.completion?.summary ? runtimeCompletionText(scene.completion) : '');
    const requirements = sceneGoalReview(scene).review?.requirements || scene.completion?.task?.requirements || [];
    const evaluationGaps = scene.completion?.outcome === 'completed' ? [] : sceneEvaluation(scene).snapshot?.summary?.gaps || [];
    const gaps = new Set([...(Array.isArray(scene.completion?.gaps) ? scene.completion.gaps : []), ...evaluationGaps, ...requirements.filter(r => r.status !== 'met').map(r => r.text)].filter(x => typeof x === 'string' && x.trim()));
    $('.war-gaps').innerHTML = [...gaps].map(gap => `<li>${escapeHtml(gap)}</li>`).join('');
    const count = scene.sources?.length || 0;
    $('.war-result-links').innerHTML = count ? trace('sources', escapeHtml(t('{count} 条来源', {count}))) : '';
  }
  function showDetail(next) {
    detail = next; onRegionChange?.(next?.type === 'region' ? next.id : null);
    render(scene, ctx);
    if (next) { const c = cell('detail'); c.body.scrollTop = 0; c.el.scrollIntoView?.({block: 'nearest'}); }
  }
  attachLog();
  root.addEventListener('click', event => {
    const button = event.target.closest('[data-war-trace],[data-war-record],[data-war-region],[data-war-back],[data-war-close],[data-war-result]');
    if (!button) return;
    onInteract?.();
    if (button.dataset.warTrace) showDetail({type: 'trace', key: button.dataset.warTrace});
    else if (button.dataset.warRecord) showDetail({type: 'record', id: button.dataset.warRecord});
    else if (button.dataset.warRegion) showDetail({type: 'region', id: button.dataset.warRegion});
    else if (button.hasAttribute('data-war-back')) showDetail(null);
    else if (button.hasAttribute('data-war-result')) $('.war-result').scrollIntoView?.({block: 'nearest'});
    else if (button.hasAttribute('data-war-close')) onClose?.();
  });
  root.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    event.stopPropagation(); if (detail) showDetail(null); else onClose?.();
  });
  let ticker = 0;
  return {
    render, showRecord(id) { showDetail({type: 'record', id}); }, back() { showDetail(null); },
    restore(region, runId = null) { detail = EXECUTION_MODULES.some(m => m.id === region) ? {type: 'region', id: region} : null; keepDetail = runId; },
    setOpen(value, {focus = false} = {}) {
      if (opened === value) return;
      opened = value; root.hidden = !value; taskMap.open(value); document.documentElement.dataset.warRoom = String(value);
      clearInterval(ticker); ticker = 0;
      if (!value) { card.dataset.playing = 'false'; return; }
      if (!orbit) {
        card.querySelector('img').src = 'opening/pose-medium-work.webp';
        orbit = createGoldGalaxy(card);
      }
      render(scene, ctx);
      if (focus) stage.focus({preventScroll: true});
    },
    dispose() { taskMap.dispose(); clearInterval(ticker); orbit?.dispose(); root.remove(); },
  };
}
