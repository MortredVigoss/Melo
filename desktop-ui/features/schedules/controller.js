// Loads the stored schedules, keeps them current while the page is open and
// sends the user's decisions. Everything is decided and saved by the server.
import { t } from '../../i18n.js';
import { bindSchedulesContext, bgRender, getBootstrap, notify, onHome, render, schedulesApi } from './context.js';

const RUNNING_MS = 4_000, IDLE_MS = 20_000, HOME_MS = 60_000;
const fresh = () => ({ tasks: [], loaded: false, loading: false, error: '', busy: '', confirming: '' });
export let schedulesState = fresh();
let timer = null, revision = 0;

export function installSchedulesController(context) {
  ++revision;
  bindSchedulesContext(context);
  clearTimeout(timer);
  timer = null;
  schedulesState = fresh();
}

const onPage = () => { const settings = getBootstrap()?.settings; return settings?.activeView === 'customize' && settings.selectedCustomizeSection === 'schedules'; };

function plan() {
  clearTimeout(timer);
  timer = setTimeout(() => { timer = null; if (onHome() || onPage()) load(); },
    onHome() ? HOME_MS : schedulesState.tasks.some(task => task.runningSince || task.waitsForChat) ? RUNNING_MS : IDLE_MS);
  timer?.unref?.();
}

async function load() {
  if (schedulesState.loading || schedulesState.busy) return;
  const started = revision;
  schedulesState.loading = true;
  const before = JSON.stringify([schedulesState.tasks, schedulesState.error, schedulesState.loaded]);
  try {
    const {tasks} = await schedulesApi.list();
    if (started !== revision) return;
    schedulesState.tasks = tasks;
    schedulesState.error = '';
  } catch (error) {
    if (started !== revision) return;
    schedulesState.error = t('定时任务读取失败：{reason}', { reason: error.message });
  }
  schedulesState.loading = false;
  schedulesState.loaded = true;
  plan();
  // An unchanged list must not disturb what the user has opened or is reading.
  if (before !== JSON.stringify([schedulesState.tasks, schedulesState.error, schedulesState.loaded])) bgRender();
}

/** Called by the renderers of this page and of the home page: what comes into view loads, then keeps itself current. */
export function ensureSchedules() {
  if (timer === null && !schedulesState.loading) Promise.resolve().then(load);
}

/** The window came back: nothing was read while it was hidden. */
export function refreshOnReturn() { if (onHome()) ensureSchedules(); }

const PROBLEMS = {
  TASK_NOT_FOUND: () => t('这个任务已经不在了。'),
  TASK_RUN_LIMIT: () => t('已有两个定时任务在运行。请稍后再试，或先停止其中一个。'),
  TASK_RUNNING: () => t('这个任务正在运行。'),
  TASK_NOT_READY: () => t('这个任务在等你处理，先点「继续」。'),
  CHAT_BUSY: () => t('这个任务的对话还没结束，可能有卡片在等你回答。处理完再运行。'),
  TASK_DAY_LIMIT: () => t('今天的用量已用完，明天会照常运行。'),
  TASK_CHANGED: () => t('任务或文件已变更，请重新核对。'),
  COMMAND_CHANGED: () => t('任务或文件已变更，请重新核对。'),
  COMMAND_NOT_WAITING: () => t('这条命令已经不在等待中。'),
};

async function act(id, action, extra = {}) {
  if (schedulesState.busy) return;
  const started = ++revision;
  schedulesState.loading = false;
  schedulesState.busy = id;
  schedulesState.confirming = '';
  render();
  try {
    const {tasks} = await schedulesApi.act({id,action,...extra});
    if (started !== revision) return;
    Object.assign(schedulesState, { tasks, error:'', loaded:true });
  } catch (error) {
    if (started !== revision) return;
    notify({ level: 'error', text: PROBLEMS[error.message]?.() || t('没有完成：{reason}', { reason: error.message }) });
    schedulesState.busy = '';
    await load();
    if (started !== revision) return;
  }
  schedulesState.busy = '';
  plan();
  render();
}

export const schedulesActions = {
  'schedule-action': ({ trigger: {dataset: {taskId, taskAction, requestId}} }) =>
    act(taskId, taskAction, taskAction === 'stop' ? {requestId} : {}),
  'schedule-approve-command': ({ trigger }) => act(trigger.dataset.taskId, 'approve-command', { command: trigger.dataset.command, version: trigger.dataset.version }),
  'schedule-delete': ({ trigger }) => {
    const { taskId: id, version } = trigger.dataset;
    if (version && schedulesState.confirming === version) return act(id, 'delete', { version });
    schedulesState.confirming = version || '';
    render();
  },
};
