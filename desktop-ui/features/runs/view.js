import { t, ui } from '../../i18n.js';
import { formatTime } from '../../format.js';
import { getBootstrap, endedHere, escapeHtml } from './context.js';
import { runsState } from './state.js';

const statusText = run => run.status === 'stopping' || runsState.stopping.has(run.runId) ? t('正在停止')
  : run.status === 'waiting' ? t('在等你确认') : t('正在运行');

// The name the user knows the chat by; a chat that has just been made has none yet.
function runTitle(run) {
  const chat = getBootstrap()?.chats?.find(item => item.id === run.chatId);
  return chat?.title && chat.title !== 'New chat' ? chat.title : run.title || t('未命名任务');
}

/** The runs that asked something nobody has answered, by the name the user knows them by. */
export const waitingRuns = () => runsState.runs.filter(run => run.status === 'waiting' && run.chatId && !endedHere(run.requestId))
  .map(run => ({ chatId: run.chatId, title: runTitle(run) }));

function renderRun(run) {
  const stopping = run.status === 'stopping' || runsState.stopping.has(run.runId);
  return ui`<li class="live-run is-${run.status}">
    <button type="button" class="live-run__open" data-action="open-chat" data-chat-id="${escapeHtml(run.chatId)}">
      <span class="live-run__title">${escapeHtml(runTitle(run))}</span>
      <small>${escapeHtml(statusText(run))} · ${escapeHtml(t('{time} 开始', { time: formatTime(run.startedAt) }))}</small>
    </button>
    <button type="button" class="small-button" data-action="stop-live-run" data-run-id="${escapeHtml(run.runId)}" ${stopping ? 'disabled' : ''}>${t('停止')}</button>
  </li>`;
}

// Something happened there and the user has not looked. Opening it takes it off the list.
function renderUnread(row) {
  const title = runTitle(row);
  return ui`<li class="live-run is-new">
    <button type="button" class="live-run__open" data-action="open-chat" data-chat-id="${escapeHtml(row.chatId)}">
      <span class="live-run__title">${escapeHtml(title)}</span>
      <small>${escapeHtml(row.title && row.title !== title ? t('「{title}」{state}', { title: row.title, state: row.text }) : row.text)}</small>
    </button>
  </li>`;
}

/** The button in the top bar, and under it the list of everything that runs or was not looked at yet. Nothing while there is neither. */
export function renderLiveRuns() {
  const { open } = runsState;
  // The list is a few seconds old at most. A run that ended in this window meanwhile is not offered for stopping.
  const runs = runsState.runs.filter(run => !endedHere(run.requestId));
  // A question is already in the list as the run that waits for its answer.
  const unread = runsState.unread.filter(row => !runs.some(run => run.chatId === row.chatId && run.status === 'waiting'));
  if (!runs.length && !unread.length) return '';
  const waiting = runs.filter(run => run.status === 'waiting').length;
  const news = t('{count} 段对话有新消息', { count: unread.length });
  return ui`<div class="live-runs ${waiting ? 'is-waiting' : ''} ${unread.length ? 'has-news' : ''}">
    <button type="button" class="live-runs__toggle" data-action="toggle-live-runs" aria-expanded="${open}" aria-controls="live-runs-list">
      <i aria-hidden="true"></i>${waiting ? t('{count} 项在等你确认', { count: waiting }) : runs.length ? t('正在运行 {count} 项', { count: runs.length }) : news}
      ${runs.length && unread.length ? ui`<b title="${escapeHtml(news)}" aria-label="${escapeHtml(news)}">${unread.length}</b>` : ''}
    </button>
    ${open ? ui`<ul id="live-runs-list" class="live-runs__list" aria-label="${escapeHtml(runs.length ? t('正在运行的任务') : news)}">${runs.map(renderRun).join('')}${unread.map(renderUnread).join('')}</ul>` : ''}
  </div>`;
}
