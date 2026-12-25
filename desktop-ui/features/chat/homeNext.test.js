import { setLanguage } from '../../i18n.js';
setLanguage('zh-CN');
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { escapeHtml } from '../../i18n.js';
import { homeNextItems, renderHomeNext } from './homeNext.js';

const now = new Date(2030, 0, 15, 9, 0).getTime(), at = (hour, minute = 0, day = 15) => new Date(2030, 0, day, hour, minute).getTime();
const chat = (id, messageCount = 2) => ({ id, title: `对话 ${id}`, messageCount });
const task = (id, extra) => ({ id, title: `任务 ${id}`, status: 'ready', nextRunAt: at(20), ...extra });
const items = input => homeNextItems({ now, ...input });
const brief = rows => rows.map(row => [row.kind, row.label, row.title]);

test('nothing to go on with leaves nothing on the page', () => {
  assert.deepEqual(items({}), []);
  assert.deepEqual(items({ chats: [chat('a', 0)], tasks: [task('t', { nextRunAt: at(8, 0, 16) }), task('p', { status: 'paused' })], approvals: [{ status: 'approved' }] }), []);
  assert.equal(renderHomeNext([], escapeHtml), '');
});

test('it offers what waits, the last conversation and the next task of today, each once', () => {
  const rows = items({ waiting: [{ chatId: 'a', title: '对话 a' }], chats: [chat('new', 0), chat('a'), chat('b'), chat('c')], tasks: [task('late', { nextRunAt: at(21) }), task('soon', { nextRunAt: at(18, 30) }), task('past', { nextRunAt: at(8) })] });
  assert.deepEqual(brief(rows), [['waiting', '等你确认', '对话 a'], ['chat', '接着聊', '对话 b'], ['schedule', '今天 18:30 定时', '任务 soon']]);
  assert.deepEqual(rows.map(row => [row.action, row.data]), [['open-chat', { 'chat-id': 'a' }], ['open-chat', { 'chat-id': 'b' }], ['open-customize-section', { section: 'schedules' }]]);
});

test('several questions are counted, and a queued command keeps its content to itself', () => {
  const [held] = items({ tasks: [task('t', { status: 'waiting', nextRunAt: null })], approvals: [{ status: 'pending', title: 'secret command' }] });
  assert.deepEqual([held.label, held.title, held.data], ['2 项在等你确认', '任务 t', { section: 'schedules' }]);
  const [queued] = items({ approvals: [{ status: 'pending', title: 'secret command', command: 'secret command' }] });
  assert.deepEqual([queued.title, queued.data], ['操作审批', { section: 'advanced' }]);
});

test('titles are text, and the whole one stays readable when it is cut', () => {
  const title = '<img src=x onerror=alert(1)> "很长"', document = new JSDOM(renderHomeNext(items({ chats: [{ id: 'a"b', title, messageCount: 1 }] }), escapeHtml)).window.document;
  const button = document.querySelector('nav[aria-label="接着做"] button');
  assert.equal(document.querySelector('img'), null);
  assert.deepEqual([button.title, button.querySelector('span').textContent, button.dataset.chatId], [title, title, 'a"b']);
});
