import { contractSignal } from './contracts.js';
import { currentLanguage, escapeHtml as escape, t, ui } from '../../i18n.js';

const reasons = {
  contract_failure:'契约检查未通过', permission_mismatch:'权限与操作不符', duplicate_effect:'重复执行',
  budget_mismatch:'预算记录不一致', file_outcome_unknown:'文件操作结果未知',
  protocol_mismatch:'工具回执不一致', recovery_mismatch:'恢复状态不一致',
  user_feedback: '用户指出问题', repeated_failure: '重复失败', slow_turn: '回复耗时异常',
  image_plan_changed: '图片计划已变更', unknown_effect: '执行结果未知', incomplete_delivery: '交付不完整',
};
const statuses = {
  open:'待核实', pending:'待核实', linked:'已关联作业', watching:'待观察',
  reopened:'复发', closed:'已关闭', resolved:'已关闭',
};
const signalsURL = '/api/development/signals';

export function renderSignals(state) {
  const button = (op, label, id='') => `<button type="button" class="small-button" data-action="development-signal-${op}" data-issue="${escape(id)}" ${state.busy ? 'disabled' : ''}>${escape(t(label))}</button>`;
  const snapshot = state.signals;
  if (!snapshot) return button('load','查看本机改进建议');
  return ui`<section data-development-signals class="quality-details">
    <h3 class="subsection-title">本机改进建议</h3>
    <p class="muted">仅在本机分析运行记录。载入建议后需手动创建作业。</p>
    <div class="inline-actions">
      ${snapshot.enabled ? button('disable','停止自动观察') : button('enable','开启自动观察')}
      ${button('load','刷新')}
    </div>
    <details><summary>手动分析</summary>
      <div class="config-form">
        <label class="label">${escape(t(snapshot.enabled ? '运行记录 ID（留空扫描最近记录）' : '运行记录 ID'))}<input class="config-input" data-signal-trace autocomplete="off" spellcheck="false" /></label>
        <div class="inline-actions">
          ${button('scan','扫描')}
          ${button('feedback','标记此记录有问题')}
        </div>
      </div>
    </details>
    ${snapshot.invalid ? `<p role="status">${escape(t('无法核实的记录 {count}',{count:snapshot.invalid}))}</p>` : ''}
    ${!snapshot.issues.length ? ui`<p class="muted">暂无改进建议</p>` : snapshot.issues.map(issue => {
      const date = Date.parse(issue.lastAt);
      const count = t('出现 {count} 次 · 复发 {reopened} 次 · 观察 {seen} 次',{
        count:issue.count, reopened:issue.recurrences || 0, seen:issue.observations || 0,
      });
      const proposal = state.proposal?.id === issue.id ? state.proposal : null;
      return `<details data-neural-key="signal-${escape(issue.id)}">
        <summary>${escape(t(reasons[issue.kind] || '未知'))} · ${escape(t(statuses[issue.status] || '未确认'))}${issue.risk === 'high' ? ' · '+escape(t('高风险任务')) : ''}</summary>
        <p>${escape(count)}</p>
        ${contractSignal(issue,state.busy)}
        <p class="muted">${escape(t('版本'))} ${escape(issue.version === 'unknown' ? t('未知') : issue.version || '—')} · ${Number.isFinite(date) ? escape(new Date(date).toLocaleString(currentLanguage())) : '—'}</p>
        ${issue.jobId ? `<p>${escape(t('已关联作业'))} <code>${escape(issue.jobId)}</code></p>` : ''}
        ${issue.releaseSha ? `<p>${escape(t('已发布版本'))} <code>${escape(issue.releaseSha)}</code></p>` : ''}
        ${proposal ? `<p>${escape(proposal.goal)}</p><pre>${escape(JSON.stringify(proposal.commands))}</pre>
          ${button('adopt','替换草稿中的目标和命令',issue.id)} ${button('cancel','取消')}` : ['open','reopened'].includes(issue.status) ? button('propose','预览开发建议',issue.id) : ''}
      </details>`;
    }).join('')}
  </section>`;
}

// Only the local, explicitly selected issue travels with the new job.
export async function handleSignalAction(state, operation, trigger, api) {
  const id = trigger.dataset.issue;
  if (operation === 'unlink') { state.issue = null; return; }
  if (operation === 'cancel') { state.proposal = null; return; }
  if (operation === 'adopt' || operation === 'propose') {
    const issue = state.signals?.issues.find(row => row.id === id);
    if (!issue || !['open','reopened'].includes(issue.status)) throw Error(t('请刷新后重试'));
    if (operation === 'propose') {
      const draft = await api(signalsURL,{method:'POST',body:{action:'proposal',id}});
      if (draft.id !== id || typeof draft.goal !== 'string' || !Array.isArray(draft.commands)) throw Error(t('请刷新后重试'));
      if ((draft.kind && draft.kind !== issue.kind) || (draft.version && draft.version !== issue.version) ||
          (issue.kind === 'contract_failure' && (!issue.contract?.evidenceHash ||
            issue.contract.evidenceHash !== draft.contract?.evidenceHash))) throw Error(t('请刷新后重试'));
      state.proposal = draft;
      return;
    }
    if (state.proposal?.id !== id) throw Error(t('请刷新后重试'));
    const form = globalThis.document?.querySelector('[data-development-form]');
    const values = {goal:state.proposal.goal, commands:JSON.stringify(state.proposal.commands)};
    for (const [key,value] of Object.entries(values)) {
      state.draft[key] = value;
      const field = form?.querySelector(`[name="${key}"]`);
      if (field) field.value = value;
    }
    state.transfer = false;
    // Synthetic trace probes are attached to proposals only. Keep the
    // ordinary-job constraint even after switching away from a trial draft.
    state.issue = {id,kind:issue.kind,version:issue.version,evidence:issue.contract?.evidenceHash,
      probe:state.proposal.probe != null};
    state.proposal = null;
    if (form) {
      const draft=form.querySelector('[data-neural-key="draft-development"]');
      if (draft) draft.open = true;
      form.querySelector('[name="goal"]')?.focus();
    }
    return;
  }
  let body;
  if (operation === 'enable' || operation === 'disable') {
    body = {action:'configure', enabled:operation === 'enable'};
  } else if (operation === 'scan' || operation === 'feedback') {
    const traceId = globalThis.document?.querySelector('[data-signal-trace]')?.value.trim();
    if (!traceId && (operation === 'feedback' || !state.signals?.enabled)) throw Error(t('请先填写运行记录 ID。'));
    body = {action:'scan', ...(traceId ? {traceId} : {}), ...(operation === 'feedback' ? {feedback:true} : {})};
  } else if (operation !== 'load') throw Error(t('请刷新后重试'));
  const result = await api(signalsURL,body ? {method:'POST',body} : undefined);
  state.signals = Array.isArray(result?.issues) ? result : await api(signalsURL);
  state.proposal = null;
}
