// Up to three things to go on with, under the home composer: what waits for the user, the last conversation and
// today's next scheduled task. Each one opens its place; nothing is approved or run from here.
import { t, ui } from '../../i18n.js';
import { formatTime } from '../../format.js';

const chatTarget = id => ({ action: 'open-chat', data: { 'chat-id': id } });
const pageTarget = section => ({ action: 'open-customize-section', data: { section } });

/** `waiting`: running tasks with an unanswered card, `{ chatId, title }`. `tasks`: the scheduled tasks as the server lists them. */
export function homeNextItems({ waiting = [], tasks = [], approvals = [], chats = [], now = Date.now() }) {
  const items = [];
  const held = tasks.filter(task => task.status === 'waiting'), queued = approvals.filter(row => row.status === 'pending');
  const questions = [
    ...waiting.map(run => ({ title: run.title, ...chatTarget(run.chatId) })),
    ...held.map(task => ({ title: task.title, ...pageTarget('schedules') })),
    // What a queued command would do stays on its own page.
    ...queued.map(() => ({ title: t('操作审批'), ...pageTarget('advanced') })),
  ];
  if (questions.length) items.push({ kind: 'waiting', label: questions.length > 1 ? t('{count} 项在等你确认', { count: questions.length }) : t('等你确认'), ...questions[0] });
  const asked = new Set(waiting.map(run => run.chatId));
  const last = chats.find(chat => chat.messageCount > 0 && !asked.has(chat.id));
  if (last) items.push({ kind: 'chat', label: t('接着聊'), title: last.title, ...chatTarget(last.id) });
  const today = new Date(now).toDateString();
  const next = tasks.filter(task => task.status === 'ready' && task.nextRunAt > now && new Date(task.nextRunAt).toDateString() === today)
    .sort((a, b) => a.nextRunAt - b.nextRunAt)[0];
  if (next) items.push({ kind: 'schedule', label: t('今天 {time} 定时', { time: formatTime(next.nextRunAt, { style: 'minute' }) }), title: next.title, ...pageTarget('schedules') });
  return items;
}

export function renderHomeNext(items, escape) {
  if (!items.length) return '';
  return ui`<nav class="home-next" aria-label="${escape(t('接着做'))}">${items.map(item => ui`<button type="button" class="home-next__item is-${item.kind}" data-neural-key="home-next-${item.kind}" data-action="${item.action}" ${Object.entries(item.data).map(([name, value]) => `data-${name}="${escape(value)}"`).join(' ')} title="${escape(item.title)}"><small>${escape(item.label)}</small><span>${escape(item.title)}</span></button>`).join('')}</nav>`;
}
