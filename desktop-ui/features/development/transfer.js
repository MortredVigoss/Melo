import { currentLanguage, escapeHtml as escape, t, ui } from '../../i18n.js';

export const guideCommands = [['node','--check','src/development/repairGuide.js']];
export const guideDefaults = {
  transferGoal:'', transferTasks:'1', transferTokens:'200000', transferMinutes:'90', transferMetric:'tokens', transferObjective:'quality', parentId:'',
};

const eligible = row => row.promoted === true && row.generation === 1;
const number = value => value.toLocaleString(currentLanguage());

export function previewTransfer({draft, iterationLimits:limits, jobs}) {
  const transfer = limits?.transfer;
  const tasks = Number(draft.transferTasks), total = Number(draft.transferTokens), minutes = Number(draft.transferMinutes);
  const problem = message => ({ blocked:true, message });
  if (!transfer) return problem(t('对照预算尚未加载，请刷新。'));
  const selected = draft.parentId;
  if (selected && !jobs.some(job => job.id === selected && eligible(job))) return problem(t('上一代已不可用，请重新选择。'));
  if (!transfer.tasks.includes(tasks) || !Number.isSafeInteger(total) || total < 1 || total > limits.maxTokens ||
      !Number.isSafeInteger(minutes) || minutes < limits.minMinutes || minutes > limits.maxMinutes) {
    return problem(t('请核对对照次数和预算。'));
  }
  const perTask = transfer.tokensPerPair * (selected ? 1.5 : 1);
  const needed = Math.max(limits.minTokens, transfer.baseTokens + tasks * perTask);
  const maximum = total < limits.minTokens ? 0 : Math.floor((total-transfer.baseTokens)/perTask);
  const possible = Math.max(0,...transfer.tasks.filter(count => count <= maximum));
  const estimate = t('本次至少需要 {min} token。当前预算最多支持 {pairs} 组。', {min:number(needed), pairs:number(possible)});
  if (total < needed) return problem(t('预算不足') + ' · ' + estimate);
  if (!draft.transferGoal.trim()) return problem(t('请填写开发目标。'));
  const note = tasks < limits.trialPairs ? t('仅供试跑，样本不足。') :
    tasks < limits.promotionTasks ? t('试验仅显示趋势，不能晋级。') : t('结果取决于独立任务的完成情况和回归检查。');
  return { blocked:false, message:estimate+' '+note, iteration: {
    mode:'transfer', tasks, totalTokens:total, minutes,
    objective:draft.transferObjective, metric:draft.transferMetric,
    ...(selected ? {parentId:selected} : {}),
  }};
}

export function transferFields(state, preview) {
  const {draft,iterationLimits:limits,jobs}=state;
  const parents=jobs.filter(eligible);
  const option = (key, value, text) =>
    `<option value="${escape(value)}" ${draft[key]===String(value) ? 'selected':''}>${escape(text)}</option>`;
  return ui`<div class="config-form" data-development-iteration data-neural-key="transfer-fields">
    <p class="muted">在独立任务中比较开发能力。仅允许修改 repairGuide.js。普通作业草稿已保留。</p>
    <label class="label">开发目标<textarea class="config-textarea" name="transferGoal">${escape(draft.transferGoal)}</textarea></label>
    <label class="label">上一代<select class="config-input" name="parentId">
      ${option('parentId','',t('初始基线'))}
      ${parents.map(row => option('parentId',row.id, row.id.slice(-8)+' · '+row.goal.slice(0,18))).join('')}
      ${draft.parentId && !parents.some(p=>p.id===draft.parentId) ? option('parentId',draft.parentId,t('未验证')) : ''}
    </select></label>
    <label class="label">独立任务数<select class="config-input" name="transferTasks">
      ${(limits?.transfer?.tasks || []).map(n => option('transferTasks', n, n)).join('')}
    </select></label>
    <label class="label">实验目标<select class="config-input" name="transferObjective">
      ${option('transferObjective','quality',t('提高成功率'))}
      ${option('transferObjective','efficiency',t('节省成本或时间'))}
    </select></label>
    <label class="label">比较指标<select class="config-input" name="transferMetric">
      ${option('transferMetric','tokens','Token')}${option('transferMetric','elapsedMs',t('用时'))}
    </select></label>
    <label class="label">总 token 预算<input class="config-input" type="number" min="${escape(limits?.minTokens)}" max="${escape(limits?.maxTokens)}" name="transferTokens" value="${escape(draft.transferTokens)}" /></label>
    <label class="label">开发时限（分钟）<input class="config-input" type="number" min="${escape(limits?.minMinutes)}" max="${escape(limits?.maxMinutes)}" name="transferMinutes" value="${escape(draft.transferMinutes)}" /></label>
    <p class="muted" role="status" data-development-estimate>${escape(preview.message)}</p>
    <details><summary>必需验证命令（JSON 参数数组）</summary><pre>${escape(JSON.stringify(guideCommands))}</pre></details>
  </div>`;
}
