import { setLanguage } from '../../i18n.js';
setLanguage('zh-CN');
import test from 'node:test';
import assert from 'node:assert/strict';
import { installApprovalsFeature } from '../approvals/index.js';
import { escapeHtml } from '../../i18n.js';
import { installSchedulesFeature } from './index.js';

const HOUR = 3_600_000, NOW = Date.now();
const tick = () => new Promise(done => setImmediate(done));
const base = { id: 'task_1', version: 'current', title: '<b>摘要</b>', prompt: '整理 <i>资料</i>', chatId: 'chat-1', status: 'ready', pausedFor: null, failures: 0, runningSince: null, commands: [], runs: [],
  schedule: { kind: 'weekly', days: [1, 3], time: '09:00', timeZone: 'Asia/Tokyo' }, nextRunAt: NOW + HOUR, limits: { dayTokens: 1_200_000 }, usage: { tokens: 0 } };
const ran = extra => ({ requestId: 'r', startedAt: new Date(NOW).toISOString(), outcome: 'completed', tokens: 10, waiting: [], ...extra });

function page(tasks, act = async () => ({ tasks }), onHome = () => false) {
  const sent = [], notices = [];
  const feature = installSchedulesFeature({
    api: (path, options) => { if (!options) return Promise.resolve({ tasks }); sent.push(options.body); return act(options.body); },
    getBootstrap: () => ({ settings: { activeView: 'customize', selectedCustomizeSection: 'schedules' } }), onHome, render() {}, bgRender() {}, notify: row => notices.push(row), escapeHtml });
  return { sent, notices, feature, html: async () => { feature.renderPane(); await tick(); return feature.renderPane(); },
    press: (action, dataset) => feature.actions[action]({ trigger: { dataset } }) };
}

test('the page shows what is planned and keeps user text out of the markup', async () => {
  const empty = page([]);
  assert.match(await empty.html(), /还没有定时任务/);
  const html = await page([base]).html();
  assert.match(html, /每周 周一、周三 09:00/);
  assert.match(html, /Asia\/Tokyo/);
  assert.match(html, /&lt;b&gt;摘要/);
  assert.doesNotMatch(html, /<i>资料/);
  assert.match(html, /data-task-action="pause"/);
});

test('each state offers what can be done in it', async () => {
  const offered = async task => [...(await page([{ ...base, ...task }]).html()).matchAll(/data-task-action="(\w+)"/g)].map(match => match[1]);
  assert.deepEqual(await offered({}), ['run', 'pause']);
  assert.deepEqual(await offered({ runningSince: new Date(NOW).toISOString() }), ['stop']);
  assert.deepEqual(await offered({ status: 'paused', pausedFor: 'failures', failures: 3 }), ['resume']);
  assert.deepEqual(await offered({ schedule: { kind: 'once', at: NOW - HOUR, timeZone: 'UTC' }, nextRunAt: null, runs: [ran()] }), ['run']);
  assert.match(await page([{ ...base, runs: [ran({ dueAt: NOW - HOUR })] }]).html(), /补跑，原定/);
});

test('a task that is due while its chat is in use says so and offers the chat', async () => {
  const html = await page([{ ...base, nextRunAt: NOW - HOUR, waitsForChat: true }]).html();
  assert.match(html, /等对话结束/);
  assert.match(html, /data-schedule-chat-busy/);
  assert.match(html, /data-action="open-chat"/);
  assert.doesNotMatch(html, /data-task-action="run"|下次 \d/);
  assert.doesNotMatch(await page([base]).html(), /data-schedule-chat-busy/);
});

test('only a command shown in full can be allowed, and deleting asks once more', async () => {
  const waiting = [{ operation: 'bash', target: 'make "digest"', exact: true, approval: { status: 'missing', version: 'shown' } }, { operation: 'bash', target: 'curl [redacted]' }, { operation: 'delete', target: 'old.md' }];
  const p = page([{ ...base, status: 'waiting', nextRunAt: null, runs: [ran({ outcome: 'needs_user', waiting })] }]);
  const html = await p.html();
  assert.equal(html.match(/schedule-approve-command/g).length, 1);
  assert.match(html, /data-command="make &quot;digest&quot;"/);
  await p.press('schedule-approve-command', { taskId: 'task_1', command: 'make "digest"', version: 'shown' });
  await p.press('schedule-delete', { taskId: 'task_1', version: 'current' });
  assert.equal(p.sent.length, 1);
  assert.match(await p.html(), /确认删除/);
  await p.press('schedule-delete', { taskId: 'task_1', version: 'current' });
  assert.deepEqual(p.sent, [{ id: 'task_1', action: 'approve-command', command: 'make "digest"', version: 'shown' }, { id: 'task_1', action: 'delete', version: 'current' }]);
});

test('a command the system sandbox stopped cannot be allowed from the page', async () => {
  const html = await page([{ ...base, status: 'waiting', nextRunAt: null, runs: [ran({ outcome: 'needs_user', waiting: [{ operation: 'bash_outside_sandbox', target: 'make digest' }] })] }]).html();
  assert.match(html, /data-schedule-sandboxed/);
  assert.doesNotMatch(html, /schedule-approve-command|bash_outside_sandbox/);
});

test('a refused action is explained and the list is read again', async () => {
  const p = page([base], async () => { throw new Error('TASK_RUNNING'); });
  await p.html();
  await p.press('schedule-action', { taskId: 'task_1', taskAction: 'run' });
  assert.equal(p.notices[0].text, '这个任务正在运行。');
  assert.doesNotMatch(await p.html(), /aria-busy/);
});

test('the card says what the task does, when, and what it may touch', () => {
  const approvals = installApprovalsFeature({ getBootstrap: () => ({}), app: null, api() {}, render() {}, bgRender() {}, notify() {}, refreshBootstrap() {}, toolPermissions: () => [], setToolPermissions() {}, escapeHtml, icon: { chip: '' } });
  const html = approvals.renderTaskScopePrompt({ requestId: 'request', kind: 'task_scope', toolIds: ['scheduled_task'],
    schedule: { title: '<b>摘要</b>', prompt: '整理资料', when: { kind: 'interval', minutes: 120, from: NOW, timeZone: 'UTC' }, firstRunAt: NOW + 2 * HOUR, commands: ['make digest', 'echo <x>'] } });
  assert.match(html, /每 2 小时 · UTC/);
  assert.match(html, /整理资料/);
  assert.match(html, /make digest\necho &lt;x&gt;/);
  assert.match(html, /自己再加载的其他文件不会核对/);
  assert.doesNotMatch(html, /<b>摘要|本对话允许/);
  assert.match(html, /tool-permission-allow-task/);
  assert.match(html, /tool-permission-deny/);
});

test('the delete card shows the task, current Agent and state without offering a lasting grant', () => {
  const approvals = installApprovalsFeature({ getBootstrap: () => ({ customize: { agents: [{ id: 'qa', name: 'Assistant <QA>' }] } }), app: null, api() {}, render() {}, bgRender() {}, notify() {}, refreshBootstrap() {}, toolPermissions: () => [], setToolPermissions() {}, escapeHtml, icon: { chip: '' } });
  const html = approvals.renderTaskScopePrompt({ requestId: 'ask', kind: 'task_scope', toolIds: ['scheduled_task'],
    schedule: { action: 'delete', title: base.title, prompt: base.prompt, agentId: 'qa', status: 'paused', when: base.schedule } });
  assert.match(html, /删除定时任务/);
  assert.match(html, /Assistant &lt;QA&gt;/);
  assert.match(html, /已暂停/);
  assert.match(html, /&lt;b&gt;摘要/);
  assert.doesNotMatch(html, /创建定时任务|tool-permission-allow-session/);
});

test('an input change needs a fresh versioned approval even if the exact command has not changed', async () => {
  const command = 'make report', approval = { version: 'snapshot-a', status: 'changed', files: ['Makefile', 'build<job>.js'] };
  const p = page([{ ...base, status: 'waiting', commands: [command], runs: [ran({ waiting: [{ operation: 'bash', target: command, exact: true, approval }] })] }]);
  const html = await p.html();
  assert.match(html, /data-version="snapshot-a"/);
  assert.match(html, /重新允许/);
  assert.match(html, /Makefile/);
  assert.match(html, /build&lt;job&gt;.js/);
  assert.doesNotMatch(html, />已允许</);
  await p.press('schedule-approve-command', { taskId: base.id, command, version: approval.version });
  assert.deepEqual(p.sent, [{ id: base.id, action: 'approve-command', command, version: approval.version }]);
});

test('the task page explains that both scheduled places are occupied', async () => {
  const p = page([base], async () => { throw new Error('TASK_RUN_LIMIT'); });
  await p.html();
  await p.press('schedule-action', { taskId: base.id, taskAction: 'run' });
  assert.match(p.notices[0].text, /已有两个定时任务/);
  assert.doesNotMatch(await p.html(), /aria-busy/);
});

test('refreshing a task between clicks requires a new delete confirmation', async () => {
  const p = page([{ ...base, version: 'first' }]);
  await p.html();
  const click = version => p.press('schedule-delete', { taskId: base.id, version });
  await click('first');
  await click('after-change');
  assert.equal(p.sent.length, 0);
  await click('after-change');
  assert.deepEqual(p.sent, [{ id: base.id, action: 'delete', version: 'after-change' }]);
});

test('a stop carries the displayed request id even when a later run exists',async()=>{
  const p=page([{...base,runningSince:new Date().toISOString(),runningRequestId:'attempt-one'}]);
  assert.match(await p.html(),/data-request-id="attempt-one"/);
  await p.press('schedule-action',{taskId:base.id,taskAction:'stop',requestId:'attempt-one'});
  assert.deepEqual(p.sent,[{id:base.id,action:'stop',requestId:'attempt-one'}]);
});

test('a list arriving after an action cannot overwrite the acknowledged result',async()=>{
  for(const reject of [false,true]){
    const late=Promise.withResolvers();
    const feature=installSchedulesFeature({api:(_,options)=>options?Promise.resolve({tasks:[{...base,status:'paused'}]}):late.promise,
      getBootstrap:()=>({settings:{activeView:'customize',selectedCustomizeSection:'schedules'}}),onHome:()=>false,
      render(){},bgRender(){},notify(){},escapeHtml});
    feature.renderPane();await tick();
    await feature.actions['schedule-action']({trigger:{dataset:{taskAction:'pause',taskId:base.id}}});
    if(reject) late.reject(new Error('old read')); else late.resolve({tasks:[base]});
    await tick();
    assert.equal(feature.getState().tasks[0].status,'paused');
    assert.equal(feature.getState().error,'');
    assert.equal(feature.getState().loading,false);
  }
});
