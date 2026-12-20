import { currentLanguage, escapeHtml as escape, t } from '../../i18n.js';

const stateLabel = {
  running:'进行中', interrupted:'已中断', stopped:'已停止', blocked:'受阻',
  awaiting_review:'待人工核对', recorded:'已完成', 'unchanged-toolchain':'开发工具未变',
};
const decisionLabel = {
  regression:'出现退步', 'repair-observed':'观察到新增通过', 'acceptance-incomplete':'验收未完成',
  inconclusive:'不可比较', 'measured-improvement':'达到预设改善幅度',
  'insufficient-repetitions':'样本不足', 'no-demonstrated-improvement':'收益未证实',
  'quality-improved':'成功率提高', 'efficiency-improved':'效率提高',
};
const metricLabel = {tokens:'Token', elapsedMs:'用时', toolCalls:'工具调用'};
const number = value => Number.isFinite(value) ? value.toLocaleString(currentLanguage()) : '—';

// Empty optional fields keep an ordinary job independent of comparison limits.
export function previewComparison(draft, limits) {
  const count = Number(draft.repetitions), total = Number(draft.totalTokens), minutes = Number(draft.minutes);
  const active = Boolean(draft.nextGoal.trim() || draft.acceptance.trim());
  const problem = message => ({ active, blocked:active, message });
  if (!limits || ![limits.tokensPerPair, limits.maxRepetitions].every(n => Number.isSafeInteger(n) && n > 0)) {
    return problem(t('对照预算尚未加载，请刷新。'));
  }
  if (!Number.isSafeInteger(count) || count < 1 || count > limits.maxRepetitions ||
      !Number.isSafeInteger(total) || total < 1 || total < limits.minTokens || total > limits.maxTokens ||
      !Number.isSafeInteger(minutes) || minutes < limits.minMinutes || minutes > limits.maxMinutes) return problem(t('请核对对照次数和预算。'));
  const needed = count * limits.tokensPerPair;
  const possible = Math.min(limits.maxRepetitions, Math.floor(total / limits.tokensPerPair));
  const estimate = t('本次至少需要 {min} token。当前预算最多支持 {pairs} 组。', {min:number(needed), pairs:number(possible)});
  if (needed > total) return problem(t('预算不足') + ' · ' + estimate);
  if (active && (!draft.nextGoal.trim() || !draft.acceptance.trim())) {
    return problem(t('启用对照需填写下一代任务和验收脚本。') + ' ' + estimate);
  }
  return { active, blocked:false, message:estimate + ' ' + (count < limits.trialPairs
    ? t('仅供试跑，样本不足。') : t('同题重复仅看趋势。晋级需 {tasks} 道独立任务。',{tasks:limits.promotionTasks})) };
}

export function engineeringStatus(job, labels) {
  if (job.status === 'awaiting_merge' && (job.iteration || job.iterationRole || job.comparisonState)) return t('工程验证通过');
  return t(labels[job.status] || job.status);
}

export function comparisonSummary(job, labels) {
  const it = job.iteration;
  if (!it) return '';
  const assessment = it.assessment;
  const rows = [];
  if (it.comparisonState) {
    rows.push([t('两代开发对照'),t(stateLabel[it.comparisonState] || '未验证'),it.error].filter(Boolean).join(' · '));
  }
  if (assessment) {
    rows.push(t(decisionLabel[assessment.decision] || '未验证'));
    if (assessment.wins != null) {
      const values = Object.fromEntries(['wins','losses','bothPassed','bothFailed','invalid','distinctTasks']
        .map(key => [key, number(assessment[key])]));
      rows.push(t('新增通过 {wins} · 退步 {losses} · 不可比较 {invalid}', values));
      rows.push(t('双方通过 {bothPassed} · 双方未通过 {bothFailed} · 独立任务 {distinctTasks}', values));
    }
    if (it.mode === 'transfer' && assessment.used != null) {
      const measured = (assessment.metric === 'elapsedMs' ? 'ms' : 'token');
      rows.push(t('实际使用新能力 {count} 次', {count:number(assessment.used)}));
      rows.push([t('基线'),number(assessment.controlTotal),measured,'·',t('候选'),number(assessment.candidateTotal),measured].join(' '));
    }
    if (assessment.original) {
      rows.push(t('初始基线') + ' · ' + t('新增通过 {wins} · 退步 {losses} · 不可比较 {invalid}',{
        wins:number(assessment.original.wins), losses:number(assessment.original.losses), invalid:number(assessment.original.invalid)
      }));
    }
    if (Number.isFinite(assessment.improvement)) {
      const change = assessment.improvement.toLocaleString(currentLanguage(),{style:'percent',maximumFractionDigits:1});
      rows.push(t('节省比例') + ' · ' + t(metricLabel[assessment.metric] || '比较指标') + ' ' + change);
    }
  }
  if (job.status === 'awaiting_merge' && !job.promotion?.retiredAt) {
    rows.push(job.promotion?.valid === true ? t('已核验晋级凭据') :
      assessment?.promotable ? t('待核验晋级凭据') : t('尚未晋级，仅供检查。'));
  }
  const pairs = it.pairs?.length ? it.pairs : it.result ? [it.result] : [];
  const histories = pairs.map(({taskId,category,control,candidate,original}) => {
    const line = (label,r) => {
      const outcome = r?.accepted === true ? t('已通过') : r?.accepted === false ? t('未通过') :
        r?.status ? engineeringStatus({...r,iteration:true},labels) : t('不可比较');
      return `<p>${escape([t(label),outcome,number(r?.tokens)+' token',
        r?.toolCalls != null && number(r.toolCalls)+' '+t('工具调用'),number(r?.elapsedMs)+' ms']
        .filter(Boolean).join(' · '))}</p>`;
    };
    return `<li>${taskId ? `<code>${escape([category,taskId].filter(Boolean).join(' / '))}</code>` : ''}
      ${original ? line('初始基线',original) : ''}${line('基线',control)}${line('候选',candidate)}</li>`;
  });
  return rows.map(text => `<p>${escape(text)}</p>`).join('') + (histories.length
    ? `<details><summary>${escape(t('每组对照记录'))}</summary><ol>${histories.join('')}</ol></details>` : '');
}
