import { regressionPassed } from './contracts.js';
import { escapeHtml as escape, t } from '../../i18n.js';

const labels = { retry:'按失败摘要再试', promote:'保留实验版本', retire:'停用实验版本', merge:'合并到本地分支', push:'推送到远端' };
const confirmations = { retry:'确认另建试验', promote:'确认保留', retire:'确认停用', merge:'确认合并', push:'确认推送' };

export function releaseAllowed(job) {
  const it = job.iteration;
  return regressionPassed(job) && (!it || (it.comparisonState === 'recorded' && !it.pending && !it.inFlight &&
    !it.invalid && it.assessment?.promotable === true && job.promotion?.valid === true && !job.promotion.retiredAt));
}
function available(job, operation) {
  if (!job?.headSha || job.iteration?.mode !== 'transfer' ||
      job.iteration.comparisonState === 'running' ||
      job.promotion?.retiredAt) return false;
  if (operation !== 'retire' && (!regressionPassed(job) || job.iteration.comparisonState !== 'recorded' ||
      job.iteration.pending || job.iteration.inFlight || job.iteration.invalid || job.integration?.pending)) return false;
  if (operation === 'retry') {
    const it = job.iteration;
    return ['awaiting_review','awaiting_merge'].includes(job.status) && it.generation === 1 &&
      it.comparisonState === 'recorded' && it.assessment?.promotable === false &&
      !it.retryOf && !it.retryId && !it.pending && !it.invalid && !job.promotion?.valid;
  }
  if (operation === 'retire') return ['awaiting_review','awaiting_merge','blocked'].includes(job.status);
  if (job.status !== 'awaiting_merge') return false;
  if (operation === 'promote') return !job.promotion?.valid && job.iteration.assessment?.promotable === true;
  if (!releaseAllowed(job) || !job.repository || !job.branch) return false;
  const merged = job.integration?.merged === job.headSha;
  return operation === 'merge' ? !merged : operation === 'push' && merged && job.integration?.pushed !== job.headSha;
}

export function promotionControls(state) {
  const job = state.detail?.job;
  if (job?.iteration?.mode !== 'transfer') return '';
  const button = (op, text) => `<button type="button" class="small-button" data-action="development-decision-${op}"
    data-id="${escape(job.id)}" data-head="${escape(job.headSha)}" data-revision="${escape(job.revision)}"
    ${state.busy || state.loading ? 'disabled' : ''}>${escape(t(text))}</button>`;
  const indicators = [
    job.integration?.merged === job.headSha && '已合并到本地',
    job.integration?.pushed === job.headSha && '已推送到远端',
    job.promotion?.retiredAt && '实验版本已停用',
  ].filter(Boolean);
  const status = job.headSha && indicators.length ? `<p>${escape(indicators.map(k=>t(k)).join(' · '))}</p>` : '';
  const op = state.confirmation?.detail === state.detail ? state.confirmation.operation : null;
  if (op && available(job,op)) {
    return status + `<section class="quality-details" data-promotion-confirm>
      <h4>${escape(t(labels[op]))}</h4>
      ${op === 'retry' ? `<p>${escape(t('用剩余额度另建一次试验，换用独立任务。创建后需手动启动。'))}</p>` : ''}
      <p>${escape(t('仓库根目录'))} <code>${escape(job.repository)}</code></p>
      <p>${escape(t('目标分支'))} <code>${escape(job.branch)}</code></p>
      <p>${escape(t('候选'))} <code>${escape(job.headSha)}</code></p>
      <div class="inline-actions">${button('confirm-'+op,confirmations[op])}${button('cancel','取消')}</div>
    </section>`;
  }
  const actions = Object.keys(labels).filter(action=>available(job,action));
  return status + (actions.length ? `<div class="inline-actions">${actions.map(k=>button(k,labels[k])).join('')}</div>` : '');
}

// A click only arms the currently inspected version. Any other action,
// including refresh, invalidates that intent before an asynchronous request.
export function promotionDecision(state, action, trigger) {
  const previous = state.confirmation;
  state.confirmation = null;
  if (action === 'cancel') return null;
  const job = state.detail?.job, confirm = action.startsWith('confirm-');
  const operation = confirm ? action.slice(8) : action;
  if (!available(job,operation) || state.loading || trigger.isConnected === false ||
      trigger.dataset.id !== job.id || trigger.dataset.head !== job.headSha ||
      trigger.dataset.revision !== String(job.revision)) throw Error(t('请刷新后重试'));
  if (!confirm) {
    state.confirmation = {detail:state.detail,operation};
    return null;
  }
  if (previous?.detail !== state.detail || previous.operation !== operation) throw Error(t('请刷新后重试'));
  const body = {id:job.id,headSha:job.headSha,revision:job.revision};
  if (operation==='merge' || operation==='push') return { path:'integrate', body:{...body,operation} };
  return {path:operation,body};
}
