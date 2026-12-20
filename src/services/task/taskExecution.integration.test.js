import { removeTraceFixtureHome } from '../../testSupport/traceFixtureHome.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { updateStateAtomically, loadState } from '../../state/stateStore.js';
import { prepareTaskExecution } from './prepareTaskExecution.js';
import { finishTaskRun, recoverTaskRuns } from './taskRunLifecycle.js';
import { scheduleChatTurn } from '../chat/turnScheduler.js';
import { sendChatMessage } from '../chat/sendChatMessage.js';
import { registerPlugin, unregisterPlugin } from '../../plugins/hooks.js';
import { recordTaskApproval } from './taskApprovalCheckpoint.js';
import { exportMobileSnapshot } from '../../http/mobileSyncRoutes.js';
const home = await mkdtemp(join(tmpdir(), 'melo-task-quality-'));
process.env.MELO_HOME = home;
process.env.MELO_TEST_MODE = '1';
process.env.MELO_MOCK_RESPONSE = 'The work is ready for your review.';
test.after(async () => { unregisterPlugin('task-quality'); await removeTraceFixtureHome(home, { maxRetries: 5, retryDelay: 100 }); });

test('prepare is idempotent; real chat completion needs review and duplicate delivery never reruns', async () => {
  await updateStateAtomically(s => { s.tasks = [{ id: 'quality', title: 'Test task', summary: 'Summarize the work', owner: 'main', status: 'todo', runCount: 0 }]; });
  const [{ execution: a }, { execution: b }] = await Promise.all([prepareTaskExecution('quality', { skipBootstrap: true }), prepareTaskExecution('quality', { skipBootstrap: true })]);
  assert.equal(a.requestId, b.requestId);
  assert.equal(a.chatId, b.chatId);
  const result = await sendChatMessage({ ...a, skipBootstrap: true });
  const replay = await sendChatMessage({ ...a, skipBootstrap: true });
  assert.equal(replay.replayed, true);
  assert.equal(result.assistantMessage.id, replay.assistantMessage.id);
  const task = (await loadState()).tasks.find(t => t.id === 'quality');
  assert.equal(task.status, 'review');
  assert.equal(task.runCount, 1);
  assert.equal(task.runHistory.length, 1);
  assert.equal(task.execution.assistantMessageId, result.assistantMessage.id);
  const { execution: retry } = await prepareTaskExecution('quality', { skipBootstrap: true });
  assert.equal(retry.chatId, a.chatId);
  assert.notEqual(retry.requestId, a.requestId);
  assert.match(retry.content, /避免重复/);
});

test('cancellation is recorded, preserves history and offers a fresh explicit recovery', async () => {
  const { execution } = await prepareTaskExecution('quality', { skipBootstrap: true });
  let enter; const entered = new Promise(r => { enter = r; });
  let release; const gate = new Promise(r => { release = r; });
  registerPlugin('task-quality', { 'chat:message:before': async () => { enter(); await gate; } });
  const controller = new AbortController();
  const pending = sendChatMessage({ ...execution, signal: controller.signal, skipBootstrap: true });
  await entered;
  await assert.rejects(prepareTaskExecution('quality', { skipBootstrap: true }), /正在执行/);
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  controller.abort();
  release();
  await rejected;
  await scheduleChatTurn({ home, chatId: execution.chatId }, async () => {});
  unregisterPlugin('task-quality');
  const task = (await loadState()).tasks.find(t => t.id === 'quality');
  assert.equal(task.status, 'blocked');
  assert.equal(task.execution.status, 'cancelled');
  assert.equal(task.runHistory.length, 2);
});

test('provider error, stale completion and restart cannot falsely mark tasks done', async () => {
  const state = { tasks: [{ id: 'x', status: 'running', execution: { status: 'running', runId: 'new' } }], chatRuns: [{ status: 'running' }] };
  finishTaskRun(state, { runId: 'old' }, { message: { id: 'late', content: 'done' } });
  assert.equal(state.tasks[0].status, 'running');
  finishTaskRun(state, { runId: 'new' }, { message: { content: 'Provider failed', metadata: { executionError: 'HTTP_500' } } });
  assert.equal(state.tasks[0].status, 'blocked');
  state.tasks[0].status = 'running';
  state.tasks[0].execution = { status: 'running', runId: 'restart' };
  await recoverTaskRuns(state);
  assert.equal(state.tasks[0].status, 'blocked');
  assert.equal(state.chatRuns[0].status, 'interrupted');
  assert.match(state.tasks[0].latestNote, /不会自动重复/);
});

test('mobile checkpoint reports pending local approval without exporting grants and ignores stale runs', async () => {
  const now = new Date().toISOString();
  await updateStateAtomically(state => {
    state.tasks = [{ id: 'approval-task', title: 'Local approval', summary: 'Check the change', owner: 'main', status: 'running', updatedAt: now,
      syncRevision: 1, execution: { status: 'running', runId: 'approval-run', chatId: 'local-chat' } }];
  });
  const context = { home, env: { ...process.env, MELO_HOME: home }, runId: 'approval-run' };
  await recordTaskApproval(context, 'approval-task', 'private-operation-id', 'file_write', true);
  let state = await loadState();
  let checkpoint = exportMobileSnapshot(state).tasks[0];
  assert.equal(checkpoint.needsApproval, true);
  assert.match(checkpoint.checkpoint, /file_write/);
  assert.equal(checkpoint.revision, 2);
  assert.equal(JSON.stringify(checkpoint).includes('private-operation-id'), false);
  await recordTaskApproval({ ...context, runId: 'obsolete' }, 'approval-task', 'private-operation-id', 'file_write', false);
  assert.equal(exportMobileSnapshot(await loadState()).tasks[0].needsApproval, true);
  await recordTaskApproval(context, 'approval-task', 'private-operation-id', 'file_write', false);
  checkpoint = exportMobileSnapshot(await loadState()).tasks[0];
  assert.equal(checkpoint.needsApproval, false);
  assert.equal(checkpoint.revision, 3);
  await recordTaskApproval(context, 'approval-task', 'private-operation-id', 'file_write', true);
  await updateStateAtomically(state => finishTaskRun(state, context, { cancelled: true }));
  state = await loadState();
  assert.deepEqual(state.tasks[0].execution.pendingApprovals, {});
  assert.equal(state.tasks[0].status, 'blocked');
});

test('custom task owner survives create/update and missing owners cannot start a run',async()=>{
 const {createTask,updateTask}=await import('./taskMutations.js');
 const {normalizeAgentProfile}=await import('../../state/agentProfiles.js');
 await updateStateAtomically(state=>{state.agentProfiles.writer=normalizeAgentProfile('writer',{name:'Writer'});state.settings.defaultAgentId='writer';});
 await createTask({title:'Custom owner regression',owner:'writer'});
 const task=(await loadState()).tasks.find(t=>t.title==='Custom owner regression');assert.equal(task.owner,'writer');
 await updateTask(task.id,{owner:''});assert.equal((await loadState()).tasks.find(t=>t.id===task.id).owner,'writer');
 await assert.rejects(updateTask(task.id,{owner:'absent-agent'}),{code:'TASK_OWNER_MISSING'});
 await updateStateAtomically(state=>{state.tasks.find(t=>t.id===task.id).owner='absent-agent';});
 await assert.rejects(prepareTaskExecution(task.id,{skipBootstrap:true}),{code:'TASK_OWNER_MISSING'});
});

test('task preparation preserves histories beyond the recent-chat display limit', async () => {
  const originals = Array.from({ length: 15 }, (_, index) => ({
    id: 'preserved-chat-' + index,
    title: 'History ' + index,
    agentId: 'main',
    messages: [{ id: 'preserved-message-' + index, role: 'user', content: 'Keep history ' + index }],
    createdAt: new Date(2026, 0, index + 1).toISOString(),
    updatedAt: new Date(2026, 0, index + 1).toISOString(),
  }));
  await updateStateAtomically(state => {
    state.chats.push(...originals);
    state.tasks.push({ id: 'retention', title: 'Preserve existing chats', summary: 'Prepare only', owner: 'main', status: 'todo', runCount: 0 });
  });
  const before = await loadState();
  const { execution } = await prepareTaskExecution('retention', { skipBootstrap: true });
  const { execution: repeated } = await prepareTaskExecution('retention', { skipBootstrap: true });
  const after = await loadState();
  assert.equal(repeated.chatId, execution.chatId);
  assert.equal(repeated.requestId, execution.requestId);
  assert.equal(after.chats.length, before.chats.length + 1);
  for (const original of originals) {
    const previous = before.chats.find(chat => chat.id === original.id);
    const retained = after.chats.find(chat => chat.id === original.id);
    assert.deepEqual(retained, previous, 'task preparation must preserve ' + original.id);
  }
  const task = after.tasks.find(task => task.id === 'retention');
  assert.equal(task.runCount, 0, 'preparation must not execute the model');
});
