import { renderContracts, regressionPassed, regressionSummary, runContracts } from './contracts.js';
import { renderPatchLines } from '../../executionDetails.js';
import { t, ui } from '../../i18n.js';
import { comparisonSummary, engineeringStatus, previewComparison } from './comparison.js';
import { handleSignalAction, renderSignals } from './signals.js';
import { guideCommands, guideDefaults, previewTransfer, transferFields } from './transfer.js';
import { promotionControls, promotionDecision, releaseAllowed } from './promotion.js';

const state = { jobs: [], detail: null, loaded: false, loading: false, busy: false, error: '', draft: { ...guideDefaults, contractSeed:'', nextGoal: '', repetitions: '1', totalTokens: '200000', minutes: '90', metric: 'tokens', acceptance: '', nativeMode: 'off', nativeApp: '', requiredControl: '', repository: '', goal: '', agentId: '', reviewerId: '', commands: '[["npm","test"]]', image: 'melo-development:local' } };
const phaseLabels = { preparing:'准备构建', building:'隔离构建', signing:'签名', ready:'等待安装确认', approval:'等待系统确认', backing_up:'备份与核对', installing:'覆盖安装', verifying:'首启与数据核验', completed:'覆盖完成', waiting:'需要处理', interrupted:'执行已中断', recovering:'正在恢复旧版', rolled_back:'已恢复旧版' };
const releaseActive = row => !['completed','waiting','ready','interrupted','rolled_back'].includes(row.phase);
const labels = { preparing: '准备中', created: '待开始', implementing: '实施中', testing: '验证中', reviewing: '审查中', awaiting_review: '待人工核对', awaiting_merge: '待合并', blocked: '受阻', cancelled: '已停止', interrupted: '已中断' };
let timer;
let inspected = null, evidenceGeneration = 0;
const liveJob = job => ['implementing', 'testing', 'reviewing'].includes(job?.status);
function reviewReady(job) {
  const it = job.iteration;
  if (!regressionPassed(job) || job.promotion?.retiredAt || it?.comparisonState === 'running') return false;
  return it?.mode !== 'transfer' || (it.comparisonState === 'recorded' && !!it.assessment &&
    !it.pending && !it.inFlight && !it.invalid);
}

function canConfirm(trigger) {
  // A navigation can replace the panel without changing the job object.
  // Check the live disclosure as well: toggle events are dispatched later.
  const panel = inspected?.panel;
  if (!panel?.isConnected || !panel.open || inspected.detail !== state.detail ||
      state.loading || state.busy || state.detail.job.status !== 'awaiting_review' || !reviewReady(state.detail.job) ||
      !state.detail.job.headSha || !state.detail.diff?.trim()) return false;
  if (trigger && (!trigger.isConnected || trigger.closest('[data-development-panel]') !==
      panel.closest('[data-development-panel]'))) return false;
  return Boolean(panel.querySelector('.patch-preview .change-scroll'));
}
function updateApprovalButton() {
  const button = globalThis.document?.querySelector('[data-action="development-approve"]');
  if (button) button.disabled = !canConfirm(button);
}
// A list can still say "reviewing" when the compact details already
// describe the next revision. Compact details never include evidence.
async function loadDetail(api, id, compact = false) {
  const url = '/api/development/job?id=' + encodeURIComponent(id);
  let detail = await api(url + (compact ? '&compact=1' : ''));
  if (compact && !liveJob(detail.job)) detail = await api(url);
  if (detail.job.id !== id) throw new Error(t('请刷新后重试'));
  return detail;
}
function replaceDetail(detail) {
  state.confirmation = null;
  evidenceGeneration++;
  inspected = null;
  state.detail = detail;
}
// Keep the recorded patch in the job payload. Build only the requested
// page, and populate a single text field for raw mode on explicit request.
function patchFor(element) {
  const owner = element.closest('[data-patch-for]');
  if (!owner || !state.detail || owner.dataset.patchGeneration !== String(evidenceGeneration) ||
      owner.dataset.patchFor !== state.detail.job.id ||
      owner.dataset.patchVersion !== String(state.detail.job.revision) ||
      owner.dataset.patchHead !== (state.detail.job.headSha || '')) return null;
  return String(state.detail.diff || '');
}
globalThis.document?.addEventListener('toggle', event => {
  const panel = event.target;
  if (!panel.matches?.('[data-patch-for],.patch-raw')) return;
  const patch = patchFor(panel);
  if (patch === null) return;
  if (panel.matches('.patch-raw')) {
    panel.querySelector('textarea').value = panel.open ? patch : '';
    panel.querySelector('[role=status]').textContent = '';
  } else {
    panel.querySelector('.patch-preview').innerHTML = panel.open ? renderPatchLines(patch) : '';
    if (!panel.open) panel.querySelector('.patch-raw').open = false;
    inspected = panel.open && patch.trim() ? { panel, detail: state.detail } : null;
    updateApprovalButton();
  }
}, true);
globalThis.document?.addEventListener('click', async event => {
  const button = event.target.closest?.('[data-patch-page],[data-patch-copy]');
  if (!button) return;
  const patch = patchFor(button);
  if (patch === null) return;
  if (button.hasAttribute('data-patch-page')) {
    const preview = button.closest('.patch-preview');
    preview.innerHTML = renderPatchLines(patch, button.dataset.patchPage);
    preview.querySelector('.change-scroll').focus({preventScroll:true});
    preview.scrollIntoView({block:'nearest'});
    return;
  }
  const raw = button.closest('.patch-raw');
  try {
    await navigator.clipboard.writeText(patch);
    raw.querySelector('[role=status]').textContent = t('已复制补丁');
  } catch {
    raw.querySelector('textarea').select();
    raw.querySelector('[role=status]').textContent = t('已选中原文，请手动复制。');
  }
});

function capture() {
  const form = globalThis.document?.querySelector('[data-development-form]');
  if (form) for (const key of Object.keys(state.draft)) state.draft[key] = form.querySelector(`[name="${key}"]`)?.value ?? state.draft[key];
}
globalThis.document?.addEventListener('input', event => {
  const form = event.target.closest?.('[data-development-form]');
  if (!form || !event.target.closest('[data-development-iteration]')) return;
  capture();
  const preview = state.transfer ? previewTransfer(state) : previewComparison(state.draft, state.iterationLimits);
  form.querySelector('[data-development-estimate]').textContent = preview.message;
  form.querySelector('[data-action="development-create"]').disabled = state.busy || preview.blocked;
});

export async function refreshDevelopment({ api, render }) {
  if (state.loading) return;
  state.confirmation = null;
  capture(); state.loading = true;
  updateApprovalButton();
  const previous = state.detail;
  try {
    const result = await api('/api/development/jobs?compact=1');
    state.iterationLimits = result.iterationLimits;
    state.jobs = result.jobs; state.loaded = true;
    if (previous && previous === state.detail) {
      const job = previous.job;
      const row = state.jobs.find(item => item.id === job.id);
      const releases = await api('/api/development/releases?id=' + encodeURIComponent(job.id));
      if (state.detail !== previous) return;
      state.releases = releases.releases;
      if (!row || row.revision !== job.revision || row.status !== job.status ||
          (job.status === 'awaiting_review' && !previous.diff?.trim())) {
        const next = await loadDetail(api, job.id, liveJob(row));
        if (state.detail !== previous) return;
        replaceDetail(next);
      }
    }
    state.error = '';
  } catch (error) {
    if (state.detail === previous) { replaceDetail(null); state.error = error.message; }
  }
  finally {
    state.loading = false; render(); updateApprovalButton(); clearTimeout(timer);
    if (state.releaseSubmitted || state.releases?.some(releaseActive) || state.jobs.some(job => ['implementing', 'testing', 'reviewing'].includes(job.status) || job.comparisonState === 'running')) timer = setTimeout(() => {
      state.releaseSubmitted = false;
      if (globalThis.document?.querySelector('[data-development-panel]')) refreshDevelopment({ api, render });
    }, 2500);
  }
}
export function renderDevelopmentPanel({ profiles = [], escapeHtml: escape, api, render }) {
  capture();
  if (!state.loaded && !state.loading && !state.error) { state.loading = true; queueMicrotask(() => { state.loading = false; refreshDevelopment({ api, render }); }); }
  const options = key => profiles.map(profile => `<option value="${escape(profile.id)}" ${state.draft[key] === profile.id ? 'selected' : ''}>${escape(profile.name || profile.id)}</option>`).join('');
  const detail = state.detail, job = detail?.job, it = job?.iteration;
  const limits = state.iterationLimits;
  const contract = state.issue?.kind === 'contract_failure' || state.issue?.probe;
  const preview = contract ? {blocked:false} : state.transfer ? previewTransfer(state) : previewComparison(state.draft, limits);
  const canRelease = job && releaseAllowed(job);
  const selected = mode => state.draft.nativeMode === mode ? 'selected' : '';
  const running = job && (['implementing', 'testing', 'reviewing'].includes(job.status) || it?.comparisonState === 'running');
  const act = (kind, label) => `<button class="small-button" type="button" data-action="development-${kind}" data-id="${escape(job?.id || '')}" ${state.busy ? 'disabled' : ''}>${escape(t(label))}</button>`;
  return ui`<section class="surface-card" data-development-panel>
    <div class="header-row"><h2 class="pane-title">隔离开发</h2><button class="small-button" type="button" data-action="development-refresh" ${state.loading ? 'disabled' : ''}>刷新</button></div>
    <p class="muted">在独立容器中修改和验证候选代码。合并、推送和安装须另行确认。</p>
    <div class="inline-actions">${act('capabilities', '检查开发工具')}${act('device-hub', '打开设备窗口')}</div>
    ${state.inventory ? `<p>${escape(t('iPhone 模拟器'))} · ${escape(state.inventory.runtimes?.join(', ') || state.inventory.runtimeError || '—')} · Docker ${escape(state.inventory.imageId?.slice(0,19) || state.inventory.dockerError || '—')} · devicectl ${escape(t(state.inventory.xcodeTools?.devicectl ? '可用' : '未检测到'))} · iPhone ${state.inventory.phones ? escape(t('已连接')) + ' ' + escape(state.inventory.phones.connected) : '—'} · AXe ${escape(t(state.inventory.controls ? '可用' : '未检测到'))} · ${escape(t(state.inventory?.workerLocal ? '本机 Xcode 沙箱' : '隔离 Xcode 构建'))} ${escape(t(state.inventory.workerConfigured ? '已配置' : '未配置'))}</p>` : ''}
    <div class="config-form" data-development-form>
      <label class="label">仓库根目录<input class="config-input" name="repository" value="${escape(state.draft.repository)}" /></label>
      <label class="label">容器镜像<input class="config-input" name="image" value="${escape(state.draft.image)}" /></label>
      <p class="muted">请选择与仓库依赖锁文件匹配的本机镜像。</p>
      ${renderContracts(state)}
      ${renderSignals(state)}
      <details data-neural-key="draft-development"><summary>新建开发作业</summary><div class="config-form">
      ${state.issue && !state.transfer ? `<p role="status">${escape(t('已关联改进建议 {id}', {id:state.issue.id}))} ${act('signal-unlink','解除关联')}</p>` : ''}
      <label class="label">实施 Agent<select class="config-input" name="agentId"><option value="">${t('请选择')}</option>${options('agentId')}</select></label>
      <label class="label">审查 Agent<select class="config-input" name="reviewerId"><option value="">${t('请选择')}</option>${options('reviewerId')}</select></label>
      ${!contract && (limits?.transfer || state.transfer) ? (state.transfer ? act('regular','返回普通作业') : act('transfer','试验开发能力')) : ''}
      ${state.transfer ? transferFields(state, preview) : ui`<div data-neural-key="regular-fields" class="config-form">
      <label class="label">开发目标<textarea class="config-textarea" name="goal">${escape(state.draft.goal)}</textarea></label>
      <label class="label">必需验证命令（JSON 参数数组）<textarea class="config-textarea" name="commands">${escape(state.draft.commands)}</textarea></label>
      ${contract ? ui`<p class="muted">${state.issue.probe ? t('需先复现问题并验证候选修复，才能审核、导出或发布。') : t('将用原始用例核对修复。创建副本后需手动启动。')}</p>` : ui`<details data-development-iteration><summary>两代开发对照</summary>
        <p class="muted">留空即可执行普通开发作业。</p>
        ${act('file-pilot', '载入文件工具示例')}
        <label class="label">下一代开发任务<textarea class="config-textarea" name="nextGoal">${escape(state.draft.nextGoal)}</textarea></label>
        <label class="label">独立验收脚本（Node.js）<textarea class="config-textarea" name="acceptance">${escape(state.draft.acceptance)}</textarea></label>
        <label class="label">对照次数<input class="config-input" type="number" min="1" max="${escape(limits?.maxRepetitions)}" name="repetitions" value="${escape(state.draft.repetitions)}" /></label>
        <label class="label">总 token 预算<input class="config-input" type="number" min="${escape(limits?.minTokens)}" max="${escape(limits?.maxTokens)}" name="totalTokens" value="${escape(state.draft.totalTokens)}" /></label>
        <label class="label">开发时限（分钟）<input class="config-input" type="number" min="${escape(limits?.minMinutes)}" max="${escape(limits?.maxMinutes)}" name="minutes" value="${escape(state.draft.minutes)}" /></label>
        <label class="label">比较指标<select class="config-input" name="metric">${[['tokens','Token'],['elapsedMs','用时'],['toolCalls','工具调用']].map(([k,label]) => `<option value="${k}" ${state.draft.metric === k ? 'selected' : ''}>${escape(t(label))}</option>`).join('')}</select></label>
        <p class="muted" role="status" data-development-estimate>${escape(preview.message)}</p>
      </details>`}
      </div>`}
      <details><summary>iPhone 模拟器</summary>
        <label class="label">模拟器来源<select class="config-input" name="nativeMode"><option value="off" ${selected('off')}>${t('关闭')}</option><option value="local" ${selected('local')}>${t('本机已构建的参考应用')}</option><option value="worker" ${selected('worker')}>${t(state.inventory?.workerLocal ? '本机 Xcode 沙箱' : '隔离 Xcode 构建')}</option></select></label>
        <label class="label">参考应用的完整路径<input class="config-input" name="nativeApp" value="${escape(state.draft.nativeApp)}" placeholder="${escape(state.inventory?.referenceApp || '/…/Melo.app')}" /></label>
        <label class="label">首屏必需控件标识（候选构建，可选）<input class="config-input" name="requiredControl" value="${escape(state.draft.requiredControl)}" /></label>
      </details>
      <p class="muted">作业读取已提交的基线，在断网容器中运行。需要验证 iPhone 界面时，可在上方选择模拟器。</p>
      <button class="primary-button" type="button" data-action="development-create" ${state.busy || preview.blocked ? 'disabled' : ''}>创建隔离副本</button>
    </div></details></div>
    ${state.error ? `<p role="alert">${escape(state.error)}</p>` : ''}
    ${!state.jobs.length ? ui`<p class="empty-state compact">暂无开发作业</p>` : state.jobs.map(item => `<div class="list-row"><button type="button" class="section-button quality-details" data-action="development-open" data-id="${escape(item.id)}">${escape(item.goal)}</button><span class="chip">${escape(engineeringStatus(item, labels))}</span></div>`).join('')}
    ${job ? ui`<section class="quality-details"><h3 class="subsection-title">${escape(job.goal)}</h3>
      <p>${escape(engineeringStatus(job, labels))} · ${escape(job.id)}</p>
      <p>${t('基线')} <code>${escape(job.baseSha)}</code><br>${t('候选')} <code>${escape(job.headSha || '—')}</code></p>
      <p>${t('工作目录')} <code>${escape(job.workspace)}</code></p>
      <p>${t('验证')} ${job.tests.filter(test => test.status === 'passed').length}/${(job.commands.length + (it?.parentId && it.mode !== 'transfer' ? 1 : 0))} · ${t('审查')} ${escape(job.review?.verdict || '—')}</p>
      ${it ? `<p>${escape(t('开发代次'))} ${escape(it.generation)} · ${escape(t('尝试次数'))} ${it.attempts.length}/${escape(it.maxAttempts)} · token ${escape(it.charged)}/${escape(it.mode === 'transfer' ? it.totalTokens : it.tokenLimit)}</p>` : ''}
      ${regressionSummary(job)}
      ${comparisonSummary(job, labels)}
      ${it?.pending || it?.inFlight || job.integration?.pending ? `<p role="alert">${escape(t('结果未知，请先核对再继续'))}</p>` : ''}
      ${promotionControls(state)}
      ${it?.role === 'initial' && (job.status === 'awaiting_merge' || (it.mode === 'transfer' && job.status === 'awaiting_review')) && !running && !job.promotion?.retiredAt && !it.pending && !it.inFlight && !it.invalid && it.comparisonState !== 'recorded' ? act('compare','核对或继续对照') : ''}
      ${job.activity?.length ? `<details open><summary>${escape(t('最近操作'))}</summary><ol>${job.activity.slice(-8).map(a => `<li>${escape(a.label)} · ${escape(a.status)} · ${escape(new Date(a.at).toLocaleTimeString())}</li>`).join('')}</ol></details>` : ''}
      ${job.simulator ? `<div><h4>${escape(t('iPhone 模拟器'))} · ${escape(t(job.simulator.mode === 'worker' ? (job.simulator.host === 'local-sandbox' ? '本机 Xcode 沙箱' : '隔离 Xcode 构建') : '本机已构建的参考应用'))}</h4>
        ${running ? '' : ['prepare','inspect','screenshot','close'].map((k,i) => act('sim-'+k,['启动模拟器','读取界面','截取屏幕','结束模拟器'][i])).join(' ')}
        ${running ? '' : `<div class="config-form"><label class="label">${escape(t('控件标识'))}<input data-sim-selector /></label><div class="inline-actions">${act('sim-tap','点击控件')} ${act('sim-assert','核对控件')}</div><label class="label">${escape(t('模拟器输入'))}<input data-sim-text autocomplete="off" /></label>${act('sim-type','输入到模拟器')}</div>`}
        ${job.simulator.screenshot ? act('screen','查看最近截图') : ''}
        ${state.screen?.id === job.id ? `<img alt="${escape(t('最近截图'))}" class="development-screenshot" src="${escape(state.screen.url)}">` : ''}
        ${state.observation?.id === job.id ? `<pre>${escape(state.observation.text)}</pre>` : ''}</div>` : ''}
      ${job.error ? `<p role="alert">${escape(job.error)}</p>` : ''}
      <div class="inline-actions">
        <button class="small-button" type="button" data-action="development-start" data-id="${escape(job.id)}" ${state.busy || running || job.promotion?.retiredAt || it?.pending || it?.inFlight || it?.invalid || (it?.parentId && it.mode !== 'transfer') || (it && ['awaiting_review','awaiting_merge'].includes(job.status)) ? 'disabled' : ''}>开始 / 继续</button>
        <button class="small-button" type="button" data-action="development-stop" data-id="${escape(job.id)}" ${state.busy || !running ? 'disabled' : ''}>停止</button>
        <button class="small-button" type="button" data-action="development-recover" data-id="${escape(job.id)}" ${state.busy ? 'disabled' : ''}>核对中断状态</button>
      </div>
      <details data-neural-key="candidate:${escape(JSON.stringify([job.id, job.revision, job.headSha, evidenceGeneration]))}" data-patch-generation="${evidenceGeneration}" data-patch-for="${escape(job.id)}" data-patch-version="${escape(String(job.revision))}" data-patch-head="${escape(job.headSha || '')}">
        <summary>候选改动</summary><div class="patch-preview"></div>
        <details class="patch-raw"><summary>补丁原文</summary>
          <textarea readonly wrap="off" aria-label="补丁原文"></textarea>
          <button type="button" class="small-button" data-patch-copy>复制全部</button>
          <span role="status"></span>
        </details>
      </details>
      ${detail.runs.map(run => `<details><summary>${escape(run.argv.join(' '))} · ${escape(run.status)} · ${escape(String(run.exitCode ?? '—'))}</summary><pre>${escape(run.log)}</pre>${run.truncated ? `<p>${t('仅显示日志末尾，完整日志保留在本机。')}</p>` : ''}</details>`).join('')}
      ${job.review ? `<details open><summary>${t('审查记录')}</summary><p>${escape(job.review.summary)}</p></details>` : ''}
      ${job.status === 'awaiting_review' && reviewReady(job) ? ui`<p>测试、执行或权限相关文件有改动，请核对完整 diff 与验证范围后确认。</p><p>${escape(job.sensitiveFiles.join(', '))}</p><button class="small-button" type="button" data-action="development-approve" data-revision="${escape(String(job.revision))}" data-id="${escape(job.id)}" data-head="${escape(job.headSha)}" ${!canConfirm() ? 'disabled' : ''}>已核对此版本</button>` : ''}
      ${job.status === 'awaiting_merge' && regressionPassed(job) ? ui`${job.integration?.merged === job.headSha ? '' : ui`<p>候选已通过本作业配置的 Linux 验证和审查。尚未合并；导出时会重新核对版本和证据。</p>`}<button class="small-button" type="button" data-action="development-export" data-id="${escape(job.id)}" ${state.busy ? 'disabled' : ''}>导出候选包</button>` : ''}
      ${job.status === 'awaiting_merge' && canRelease ? ui`<section><h4>原生发布</h4><div class="inline-actions">${act('prepare-mac','准备 Mac 版本')}${act('phones','选择 iPhone')}</div>
      ${(state.devices || []).map(d => `<button class="small-button" data-action="development-prepare-iphone" data-id="${escape(job.id)}" data-device="${escape(d.id)}">${escape(t('准备 iPhone 版本'))} · ${escape(d.name)} · ${escape(d.id.slice(-6))}</button>`).join('')}
      ${state.devices?.length === 0 ? escape(t('没有发现配对的 iPhone')) : ''}</section>` : ''}
      ${(state.releases || []).map(r => {
        const button = (op,title) => `<button class="small-button" data-action="development-release-${op}" data-key="${escape(r.key)}" data-digest="${escape(r.digest || '')}" data-id="${escape(job.id)}">${escape(t(title))}</button>`;
        return `<div><p>${r.target === 'mac' ? 'Mac' : 'iPhone'} · ${escape(t(phaseLabels[r.phase] || r.phase))} · ${escape(r.head.slice(0,12))}</p>
        ${r.detail ? `<p role="alert">${escape(r.detail)}</p>` : ''}
        ${r.phase === 'ready' && canRelease ? button('install','确认覆盖安装') : ''}
        ${['waiting','interrupted'].includes(r.phase) && canRelease ? button('resume','继续发布') : ''}
        ${['completed','waiting','interrupted'].includes(r.phase) && r.canRecover ? button('rollback','恢复旧版') : ''}
        ${button('show','查看发布记录与恢复工具')}</div>`;
      }).join('')}
      ${state.bundle ? ui`<details><summary>候选包已保存</summary><p>${escape(state.bundle.id)} · ${escape(state.bundle.patchHash)}</p><p>完整补丁和验收证据已保存在该作业目录的 candidate-bundle.json。</p></details>` : ''}
    </section>` : ''}
  </section>`;
}
export async function handleDevelopment(action, trigger, context) {
  if (!action?.startsWith('development-')) return false;
  if (state.busy || trigger?.isConnected === false || trigger?.disabled) return true;
  const approvalReady = action === 'development-approve' && canConfirm(trigger);
  capture(); state.busy = true; state.error = '';
  updateApprovalButton();
  try {
    const operation = action.slice('development-'.length), id = trigger.dataset.id;
    if (operation.startsWith('decision-')) {
      const next = promotionDecision(state,operation.slice(9),trigger);
      if (!next) return true;
      // Resolve even an uncertain response against the latest receipt. Never
      // retry a write when a connection fails after a successful mutation.
      replaceDetail(null);
      let selectedId = id;
      try {
        const result = await context.api('/api/development/'+next.path,{method:'POST',body:next.body});
        if (next.path === 'retry') {
          if (!result?.id || result.id===id) throw Error(t('请刷新后重试'));
          selectedId = result.id;
          state.bundle = null; state.releases = []; state.devices = null;
        }
      } catch (error) {
        if (next.path === 'retry' && ['Insufficient remaining experiment budget','Insufficient or invalid transfer budget'].includes(error.message)) {
          throw Error(t('剩余额度不足，未启动新的试验。'));
        }
        throw error;
      } finally {
        replaceDetail(await loadDetail(context.api,selectedId));
      }
      await refreshDevelopment(context);
      return true;
    }
    state.confirmation = null;
    if (operation.startsWith('contract-')) {
      await runContracts(state,operation.slice(9),trigger,context);
      return true;
    }
    const contract = state.issue?.kind === 'contract_failure' || state.issue?.probe;
    if (operation === 'transfer' && contract) throw Error(t('请先解除改进建议的关联。'));
    const publishing = operation.startsWith('prepare-') || ['phones','release-install','release-resume'].includes(operation);
    if (publishing || operation === 'export') {
      const job = state.detail?.job;
      if (state.loading || !job || job.id !== id || job.status !== 'awaiting_merge' ||
          !regressionPassed(job) || (publishing && !releaseAllowed(job))) throw Error(t('请刷新后重试'));
    }
    if (operation === 'transfer' || operation === 'regular') {
      state.transfer = operation === 'transfer';
      if (state.transfer && !state.draft.transferGoal) {
        state.draft.transferGoal = t('改进开发助手对异步中途变更、漏测分支及副作用的诊断，正常操作不能被误拦。');
      }
      return true;
    }
    if (operation.startsWith('signal-')) {
      await handleSignalAction(state, operation.slice(7), trigger, context.api);
      return true;
    }
    if (operation === 'approve') {
      const job = state.detail?.job;
      if (!approvalReady || !job || id !== job.id || job.status !== 'awaiting_review' ||
          trigger.dataset.head !== job.headSha || trigger.dataset.revision !== String(job.revision)) {
        await refreshDevelopment(context);
        return true;
      }
      // A rejected or uncertain POST must not leave the old confirmation live.
      inspected = null;
    }
    if (operation === 'file-pilot') {
      const pilot = await context.api('/api/development/file-pilot');
      // Fill only blank fields. capture() before a refresh reads the actual form.
      const form = globalThis.document?.querySelector('[data-development-form]');
      if (state.draft.commands === '[["npm","test"]]') {
        state.draft.commands = JSON.stringify([['node', '--test', 'src/development/agent.test.js', 'src/development/iteration.test.js']]);
        const field = form?.querySelector('[name="commands"]');
        if (field) field.value = state.draft.commands;
      }
      for (const key of ['goal', 'nextGoal', 'acceptance']) {
        if (state.draft[key]) continue;
        state.draft[key] = pilot[key];
        const field = form?.querySelector(`[name="${key}"]`);
        if (field) field.value = pilot[key];
      }
    } else if (operation === 'phones') state.devices = (await context.api('/api/development/release-devices')).devices;
    else if (operation.startsWith('prepare-') || operation.startsWith('release-')) {
      const prepare = operation.startsWith('prepare-');
      await context.api('/api/development/release', { method:'POST', body: { id, operation:prepare ? 'prepare' : operation.slice(8),
        target:prepare ? operation.slice(8) : undefined, device:trigger.dataset.device || '',
        key:trigger.dataset.key, artifact:trigger.dataset.digest } });
      state.releaseSubmitted = true;
    } else if (operation === 'capabilities') state.inventory = await context.api('/api/development/capabilities');
    else if (operation === 'device-hub') await context.api('/api/development/device-hub', { method: 'POST', body: {} });
    else if (operation.startsWith('sim-')) {
      const selector = globalThis.document?.querySelector('[data-sim-selector]')?.value;
      const text = globalThis.document?.querySelector('[data-sim-text]')?.value;
      const result = await context.api('/api/development/simulator', { method: 'POST', body: { id, action: operation.slice(4),
        ...(['sim-tap','sim-assert'].includes(operation) ? { selector } : {}), ...(operation === 'sim-type' ? { text } : {}) } });
      state.observation = { id, text: result.accessibility || JSON.stringify(result) };
    } else if (operation === 'screen') {
      const hash = state.detail.job.simulator.screenshot.hash;
      const { dataUrl } = await context.api('/api/development/screenshot?id=' + encodeURIComponent(id) + '&hash=' + encodeURIComponent(hash));
      state.screen = { id, url: dataUrl };
    } else if (operation === 'open') { replaceDetail(null); replaceDetail(await loadDetail(context.api, id)); state.bundle = null; state.releases = []; state.devices = null; }
    else if (operation === 'create') {
      const {repository,image,agentId,reviewerId,goal,transferGoal} = state.draft;
      if (!repository.trim() || !image.trim()) throw Error(t('请先填写仓库根目录和容器镜像。'));
      if (!agentId || !reviewerId || agentId === reviewerId) {
        throw Error(t('请选择') + ' · ' + t('实施 Agent') + ' ≠ ' + t('审查 Agent'));
      }
      if (!(state.transfer ? transferGoal : goal).trim()) throw Error(t('请填写开发目标。'));
      if (contract) {
        const issue = state.signals?.issues.find(row => row.id === state.issue.id);
        if (state.transfer || !issue || issue.kind !== state.issue.kind || issue.version !== state.issue.version ||
            !['open','reopened'].includes(issue.status) || (issue.kind==='contract_failure' &&
            (!state.issue.evidence || state.issue.evidence !== issue.contract?.evidenceHash))) throw Error(t('请刷新后重试'));
      }
      const preview = contract ? {blocked:false} : state.transfer ? previewTransfer(state) : previewComparison(state.draft, state.iterationLimits);
      if (preview.blocked) throw new Error(preview.message);
      const job = await context.api('/api/development/create', { method: 'POST', body: { ...(state.issue && !state.transfer ? { issueId: state.issue.id } : {}), repository: state.draft.repository, goal: state.transfer ? state.draft.transferGoal : state.draft.goal, agentId: state.draft.agentId, reviewerId: state.draft.reviewerId, image: state.draft.image,
        commands: state.transfer ? guideCommands : JSON.parse(state.draft.commands), iteration: state.transfer ? preview.iteration : preview.active ? { nextGoal: state.draft.nextGoal, acceptance: state.draft.acceptance, repetitions: Number(state.draft.repetitions), totalTokens: Number(state.draft.totalTokens), minutes: Number(state.draft.minutes), metric: state.draft.metric } : null,
        simulator: { mode: state.draft.nativeMode, app: state.draft.nativeApp, requiredControl: state.draft.requiredControl } } });
      if (state.issue && !state.transfer) {
        const issue = state.signals?.issues.find(row => row.id === state.issue.id);
        if (issue) Object.assign(issue, { status:'linked', jobId:job.id });
        state.issue = null;
      }
      state.bundle = null; state.releases = []; state.devices = null;
      replaceDetail(await loadDetail(context.api, job.id));
    } else if (operation !== 'refresh') {
      if (!['start', 'stop', 'recover', 'approve', 'export', 'compare'].includes(operation)) throw new Error('Unknown development action');
      const result = await context.api(`/api/development/${operation}`, { method: 'POST', body: { id, headSha: trigger.dataset.head,
        ...(operation === 'approve' ? {revision: state.detail.job.revision} : {}) } });
      state.bundle = operation === 'export' ? result : null;
      if (operation === 'export' && globalThis.window) {
        const text = JSON.stringify(result, null, 2), name = `${id}-candidate.json`;
        if (window.webkit?.messageHandlers?.meloVoice) {
          const { nativeSettings } = await import('../../localSettings.js');
          await nativeSettings('savePortableArchive', { text, name });
        }
        else {
          const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
          const link = document.createElement('a'); link.href = url; link.download = name; link.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
      }
    }
    await refreshDevelopment(context);
  } catch (error) {
    state.error = error.message;
    if (approvalReady) {
      replaceDetail(null);
      try { replaceDetail(await loadDetail(context.api, trigger.dataset.id)); }
      catch (reloadError) { state.error += ' · ' + reloadError.message; }
    }
  } finally { state.busy = false; context.render(); updateApprovalButton(); }
  return true;
}
