// Customize → Scheduled tasks: what is planned, what waits for the user and what ran.
import { formatNumber } from '../../format.js';
import { t, ui } from '../../i18n.js';
import { toolName } from '../../executionText.js';
import { ensureSchedules, schedulesState } from './controller.js';
import { escapeHtml } from './context.js';
import { momentText, whenText } from './text.js';

const LATE_MS = 5 * 60_000;
const OUTCOMES = {
  completed: () => t('已完成'), unverified: () => t('已完成，结果没有核对'), partial: () => t('部分完成'), blocked: () => t('没有完成'),
  needs_user: () => t('等你回答'), interrupted: () => t('运行到一半被打断'), cancelled: () => t('已停止'), failed: () => t('失败'),
  budget_exhausted: () => t('用完了这一次的额度'), day_limit: () => t('当天用量已满，没有运行'),
};
const STEPS = { write_new: 'file_write', write_overwrite: 'file_write', edit: 'file_edit', delete: 'file_delete', move: 'file_move', bash_outside_sandbox: 'bash' };

const finished = task => task.status === 'ready' && task.nextRunAt === null;

function statusChip(task) {
  const [tone, text] = task.runningSince ? ['is-accent', t('正在运行')]
    : task.waitsForChat ? ['is-warning', t('等对话结束')]
    : task.status === 'waiting' ? ['is-warning', t('等你处理')]
    : task.status === 'paused' ? ['is-warning', task.pausedFor === 'failures' ? t('连续失败 {count} 次，已暂停', { count: task.failures }) : task.pausedFor === 'conversation' ? t('对话已删除，已暂停') : t('已暂停')]
    : finished(task) ? ['is-muted', t('已结束')] : ['is-success', t('已安排')];
  return ui`<span class="chip ${tone}">${escapeHtml(text)}</span>`;
}

function runLine(run, task) {
  const parts = [momentText(run.startedAt, task.schedule), run.waiting?.length ? t('有步骤没做，等你决定') : OUTCOMES[run.outcome]?.() || t('结果未知')];
  if (run.dueAt && Date.parse(run.startedAt) - run.dueAt > LATE_MS && run.outcome !== 'day_limit') parts.push(t('补跑，原定 {time}', { time: momentText(run.dueAt, task.schedule) }));
  if (run.tokens) parts.push(t('{count} token', { count: formatNumber(run.tokens) }));
  if (run.error) parts.push(run.error);
  return escapeHtml(parts.join(' · '));
}

function waitingList(task) {
  const rows = task.status === 'waiting' && !task.runningSince ? task.runs[0]?.waiting || [] : [];
  if (!rows.length) return '';
  return ui`<div class="subsection" data-schedule-waiting>
    <p class="list-row-meta">这些步骤没有执行，等你决定。允许命令后点「继续」。其他步骤可以打开对话自己处理。</p>
    ${rows.map(row => {
      const approval = row.approval;
      const changed = approval?.status === 'changed';
      const action = !row.exact ? '' : approval?.status === 'allowed' ? ui`<span class="chip is-success">已允许</span>`
        : !approval?.version || approval.status === 'unavailable' ? ui`<p class="file-safety-warn">无法核对文件，请稍后刷新。</p>`
        : ui`${changed ? ui`<p class="file-safety-warn">文件已变更，旧授权失效。</p>` : ''}
          ${approval?.files?.length ? `<pre class="tool-permission-args">${escapeHtml(approval.files.join('\n'))}</pre>` : ''}
          <button class="small-button" type="button" data-action="schedule-approve-command" data-task-id="${escapeHtml(task.id)}" data-command="${escapeHtml(row.target)}" data-version="${escapeHtml(approval.version)}">${escapeHtml(changed ? t('重新允许') : t('允许这个任务运行它'))}</button>`;
      return ui`<div class="list-row-meta">${escapeHtml(toolName(STEPS[row.operation] || row.operation))} <code>${escapeHtml(row.target)}</code> ${action}</div>`;
    }).join('')}
    ${rows.some(row => row.exact) ? ui`<p class="list-row-meta">允许后每次都会运行。命令点名的文件改动后会再问你，但这些文件自己再加载的其他文件不会核对。</p>` : ''}
    ${rows.some(row => row.operation === 'bash_outside_sandbox') ? ui`<p class="list-row-meta" data-schedule-sandboxed>系统沙箱拦下了这条命令，定时任务不会在沙箱外运行它。可以改写任务，或者在对话里让 Melo 运行，由你当场放行。</p>` : ''}
  </div>`;
}

const chatNote = task => task.waitsForChat
  ? ui`<p class="list-row-meta" data-schedule-chat-busy>到时间了，但这个任务的对话还没结束，可能有卡片在等你回答。对话结束后会自动补跑一次，其他任务不受影响。</p>` : '';

function actions(task) {
  const id = escapeHtml(task.id);
  const button = (action, label, primary = false) => ui`<button class="small-button ${primary ? 'is-primary' : ''}" type="button" data-action="schedule-action" data-task-action="${action}" data-task-id="${id}" data-request-id="${escapeHtml(task.runningRequestId || '')}">${escapeHtml(label)}</button>`;
  const once = task.schedule.kind === 'once';
  const main = task.runningSince ? button('stop', t('停止这一次'))
    : task.status !== 'ready' ? button('resume', once && task.schedule.at <= Date.now() ? t('再运行一次') : t('继续'), true)
    : finished(task) ? button('run', t('再运行一次'))
    : (task.waitsForChat ? '' : button('run', t('现在运行'))) + button('pause', t('暂停'));
  return ui`<fieldset class="inline-actions" ${schedulesState.busy ? 'disabled aria-busy="true"' : ''}>
    ${main}
    ${task.runs.length || task.waitsForChat ? ui`<button class="small-button" type="button" data-action="open-chat" data-chat-id="${escapeHtml(task.chatId)}">打开对话</button>` : ''}
    <button class="small-button is-danger" type="button" data-action="schedule-delete" data-task-id="${id}" data-version="${escapeHtml(task.version || '')}">${escapeHtml(task.version && schedulesState.confirming === task.version ? t('确认删除') : t('删除'))}</button>
  </fieldset>`;
}

function taskRow(task) {
  const { timeZone } = task.schedule;
  const elsewhere = timeZone !== Intl.DateTimeFormat().resolvedOptions().timeZone;
  const next = task.status === 'ready' && task.nextRunAt !== null && !task.waitsForChat ? t('下次 {time}', { time: momentText(task.nextRunAt, task.schedule) }) : '';
  return ui`<div class="list-row" data-schedule="${escapeHtml(task.id)}" data-schedule-status="${escapeHtml(task.runningSince ? 'running' : finished(task) ? 'finished' : task.status)}">
    <div class="thread-meta">${statusChip(task)}<span class="meta-label">${escapeHtml([whenText(task.schedule), next, elsewhere ? timeZone : ''].filter(Boolean).join(' · '))}</span></div>
    <div class="list-row-title">${escapeHtml(task.title)}</div>
    ${task.runs[0] ? ui`<div class="list-row-meta">上次：${runLine(task.runs[0], task)}</div>` : ''}
    ${chatNote(task)}
    ${waitingList(task)}
    <details class="quality-details"><summary>任务内容与权限</summary>
      <pre class="tool-permission-args">${escapeHtml(task.prompt)}</pre>
      <p class="list-row-meta">可以读取，也可以在自己的文件夹里写文件。其他操作会停下来等你。</p>
      ${task.commands.length ? ui`<p class="list-row-meta">命令记录（运行前核对文件版本）</p><pre class="tool-permission-args">${escapeHtml(task.commands.join('\n'))}</pre>` : ''}
      <p class="list-row-meta">每天最多 ${escapeHtml(formatNumber(task.limits.dayTokens))} token，最近一天用了 ${escapeHtml(formatNumber(task.usage.tokens))}。</p>
    </details>
    ${task.runs.length ? ui`<details class="quality-details"><summary>运行记录 · ${task.runs.length}</summary>${task.runs.map(run => `<div class="list-row-meta">${runLine(run, task)}</div>`).join('')}</details>` : ''}
    ${actions(task)}
  </div>`;
}

export function renderSchedulesPane() {
  ensureSchedules();
  const { tasks, loaded, error } = schedulesState;
  return ui`<div class="customize-pane page-schedules"><div class="detail-card" data-schedules>
    <div><h1 class="page-title compact">定时任务</h1>
    <p class="page-kicker">到时间后 Melo 自己做事。Melo 关着时不会运行，错过的下次打开补一次。</p></div>
    ${error ? ui`<div class="alert compact-alert" role="alert">${escapeHtml(error)}</div>` : ''}
    ${!loaded ? ui`<div class="empty-state compact">正在读取…</div>`
      : tasks.length ? ui`<div class="list-stack">${tasks.map(taskRow).join('')}</div>`
      : ui`<div class="empty-state compact">还没有定时任务。在对话里告诉 Melo 要做什么、什么时候做，它会先让你确认。</div>`}
  </div></div>`;
}
