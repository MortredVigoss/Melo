import { escapeHtml as escape, t, ui } from '../../i18n.js';

const isSeed = n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
const isId = value => typeof value === 'string' && value.length > 0;
const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
const seedLabel = n => t('随机种子 {seed}',{seed:n});
// Only public case labels are translated. Raw evaluator inputs, answers,
// credentials and worker output never belong in the review panel.
const rules = {
  'preserve-exact-tool-scope':'只保留已授权的工具',
  'bind-image-plan':'图片要求变更后停用旧计划',
  'resume-only-unsent':'只恢复尚未发出的操作',
  'never-repeat-an-existing-request':'不重复执行已有请求',
  'admit-new-work':'允许新的独立请求',
  'distinguish-read-and-write':'区分读取与修改操作',
  'settle-each-reservation-once':'每笔预算预留只结算一次',
};
const ruleText = key => Object.hasOwn(rules,key) ? t(rules[key]) : key;
function eventText(item) {
  const match = /^(reserve|settle)-([AB])$/.exec(item);
  return match ? t(match[1]==='reserve' ? '预留 {id}' : '结算 {id}',{id:match[2]}) : item;
}
const statuses = {
  planned:'待复现', reproduced:'已复现，等待候选验证', passed:'回归通过',
  failed:'回归失败', unreproduced:'基线未复现',
};

function complete(row) {
  return Number.isSafeInteger(row?.total) && row.total > 0 && Number.isSafeInteger(row.failed) &&
    row.failed >= 0 && row.failed <= row.total && row.passed === (row.failed === 0);
}

// A successful-looking label must not override missing or contradictory
// evidence. The service independently rechecks the candidate and receipt.
export function regressionPassed(job) {
  if (job?.regression === undefined) return true;
  const test = job.regression;
  return test?.status === 'passed' && isId(test.caseId) && isSeed(test.seed) &&
    complete(test.before) && !test.before.passed && complete(test.after) && test.after.passed;
}

export function regressionSummary(job) {
  if (job?.regression === undefined) return '';
  const test = job.regression || {};
  const ok = regressionPassed(job);
  const label = Object.hasOwn(statuses,test.status) && (test.status !== 'passed' || ok)
    ? statuses[test.status] : '未验证';
  const row = (name, result) => !result ? '' : `<p>${escape(t(name))} · ${escape(complete(result)
    ? t('通过 {passed}/{total}，失败 {failed}',{passed:result.total-result.failed,total:result.total,failed:result.failed})
    : t('未验证'))}</p>`;
  return ui`<section class="quality-details" data-contract-regression>
    <h4>契约回归检查</h4>
    <p role="status"><strong>${escape(t(label))}</strong> · <code>${escape(test.caseId || '—')}</code></p>
    ${isId(test.example?.rule) ? `<p>${escape(ruleText(test.example.rule))}</p>` : ''}
    ${isSeed(test.seed) ? `<p>${escape(seedLabel(test.seed))}</p>` : ''}
    ${row('基线',test.before)}${row('候选',test.after)}
    ${ok ? '' : ui`<p class="muted">需先复现问题并验证候选修复，才能审核、导出或发布。</p>`}
  </section>`;
}

export function contractSignal(issue, busy) {
  if (issue.kind !== 'contract_failure') return '';
  const c = issue.contract;
  if (!isId(c?.caseId) || !isSeed(c.seed) || !validHash(c.evidenceHash)) return escape(t('未验证'));
  return ui`<p><code>${escape(c.caseId)}</code> · ${escape(seedLabel(c.seed))}</p>
    <button type="button" class="small-button" data-action="development-contract-replay" data-issue="${escape(issue.id)}"
      data-evidence="${escape(c.evidenceHash)}" ${busy ? 'disabled' : ''}>重放此用例</button>`;
}

function validateReport(report) {
  if (!/^[a-f0-9]{40}$/i.test(report?.version || '') || !validHash(report?.reportId) ||
      !isSeed(report.seed) || !Array.isArray(report.failures) ||
      !complete({...report,failed:report.failures.length}) ||
      (report.failed !== undefined && report.failed !== report.failures.length) ||
      new Set(report.failures.map(item=>item?.id)).size !== report.failures.length ||
      report.failures.some(item => !isId(item?.id) || !isId(item.rule) || !isId(item.issueId) ||
        (item.minimal != null && (!Array.isArray(item.minimal) || !item.minimal.every(isId))))) {
    throw Error(t('检查回执不完整，请重新核对。'));
  }
  return report;
}

function reportSummary(result) {
  if (!result) return '';
  const {report,repository,replay} = result;
  const {total,failures} = report;
  const label = replay ? failures.some(f=>f.id===replay) ? '已复现' : '本次未复现'
    : report.passed ? '本次检查通过' : '发现不符合契约的用例';
  return ui`<section class="quality-details" data-contract-report>
    <p role="status"><strong>${escape(t(label))}</strong> · ${escape(t('通过 {passed}/{total}，失败 {failed}',{passed:total-failures.length,total,failed:failures.length}))}</p>
    ${replay ? `<p><code>${escape(replay)}</code></p>` : ''}
    <p class="muted">${escape(repository)} · <code title="${escape(report.version)}">${escape(report.version.slice(0,12))}</code> · ${escape(seedLabel(report.seed))}</p>
    ${failures.map(f=>ui`<details data-neural-key="case-${escape(f.issueId)}">
      <summary><code>${escape(f.id)}</code> · ${escape(ruleText(f.rule))}</summary>
      ${f.minimal?.length ? ui`<p>缩减后的事件序列</p><ol>${f.minimal.map(item=>`<li><code>${escape(eventText(item))}</code></li>`).join('')}</ol>` : ''}
      <p>${escape(t('本机改进建议'))} · <code>${escape(f.issueId)}</code></p>
    </details>`).join('')}
    <details><summary>检查回执</summary><code>${escape(report.reportId)}</code></details>
  </section>`;
}

export function renderContracts(state) {
  return ui`<section class="quality-details" data-development-contracts>
    <h3 class="subsection-title">契约回归检查</h3>
    <p class="muted">用合成数据检查已提交的代码。只在本机运行，不调用模型，也不改动仓库。</p>
    <label class="label">随机种子（可选）<input class="config-input" name="contractSeed" inputmode="numeric" maxlength="10" value="${escape(state.draft.contractSeed)}" /></label>
    <button type="button" class="small-button" data-action="development-contract-scan" ${state.busy ? 'disabled' : ''}>生成并检查用例</button>
    ${state.checking ? ui`<p role="status">正在核对契约…</p>` : reportSummary(state.contractResult)}
  </section>`;
}

export async function runContracts(state, action, trigger, {api,render}) {
  const {repository,image,contractSeed} = state.draft;
  if (!repository.trim() || !image.trim()) throw Error(t('请先填写仓库根目录和容器镜像。'));
  const body = {action,repository:repository.trim(),image:image.trim()};
  let replay, expectedSeed;
  if (action==='scan') {
    if (contractSeed.trim()) {
      if (!/^\d+$/.test(contractSeed.trim()) || !isSeed(Number(contractSeed))) throw Error(t('随机种子须为 0 到 4294967295 的整数。'));
      body.seed = Number(contractSeed);
    }
  } else if (action==='replay') {
    const issue = state.signals?.issues.find(row=>row.id===trigger.dataset.issue);
    const c = issue?.contract;
    if (issue?.kind!=='contract_failure' || !isId(c?.caseId) || !isSeed(c.seed) ||
        !validHash(c.evidenceHash) || trigger.dataset.evidence !== c.evidenceHash) throw Error(t('请刷新后重试'));
    replay = c.caseId;
    expectedSeed = c.seed;
    body.issueId = issue.id;
  } else throw Error(t('请刷新后重试'));
  state.contractResult = null;
  state.proposal = null;
  state.checking = true;
  render();
  try {
    const report = validateReport(await api('/api/development/contracts',{method:'POST',body}));
    expectedSeed ??= body.seed;
    if (expectedSeed !== undefined && expectedSeed !== report.seed) throw Error(t('检查回执不完整，请重新核对。'));
    state.contractResult = {report,repository:body.repository,replay};
    const snapshot = await api('/api/development/signals');
    if (!Array.isArray(snapshot?.issues)) throw Error(t('请刷新后重试'));
    state.signals = snapshot;
  } catch (error) {
    if (['Incomplete independent observations','No contract observations were usable',
      'Independent regression evidence changed'].includes(error.message)) {
      throw Error(t('检查回执不完整，请重新核对。'));
    }
    throw error;
  } finally { state.checking = false; }
}
