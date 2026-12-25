import { closeTurn } from '../chat/turnState.js';
import { finishPartialImageReply } from '../chat/imageTurnState.js';
import { buildTaskAcceptance } from './taskAcceptance.js';
import { attachToolTrace, readToolTraceText } from '../chat/toolTraceReplay.js';
import { recordFailure } from '../../runtime/failureCounters.js';

/** What a task says when Melo ended under it, by a quit as well as by a crash. */
export const interruptedByRestart = () => new Error('Melo 重启导致执行中断。请检查已有修改，再继续修复；不会自动重复操作。');
// Task state follows a real chat turn. A model reply is evidence for review,
// never proof that the user's acceptance criteria have been met.
export function beginTaskRun(state, context) {
  const task = state.tasks?.find(t => t.execution?.requestId === context.requestId && t.execution.chatId === context.chatId);
  if (!task) return;
  if (task.execution.status !== 'prepared') throw new Error('此任务已有执行记录，请先检查结果再重试。');
  Object.assign(task.execution, { status: 'running', runId: context.runId, startedAt: context.startedAt });
  task.status = 'running';
    task.syncRevision = (task.syncRevision || 1) + 1;
  task.updatedAt = context.startedAt;
  task.lastRunAt = context.startedAt;
  task.runCount = (task.runCount || 0) + 1;
}
export function finishTaskRun(state, context, { message, error, cancelled = false } = {}) {
  const task = state.tasks?.find(t => t.execution?.runId === context.runId && t.execution.status === 'running');
  if (!task) return;
  task.execution.pendingApprovals = {};
  task.acceptance = buildTaskAcceptance(message);
  const failed = !!error || !!message?.metadata?.executionError || task.acceptance.failures.length > 0;
  const status = cancelled ? 'cancelled' : failed ? 'failed' : 'review';
  const note = message?.content || error?.message || '执行中断，请检查记录后继续。';
  Object.assign(task.execution, { status, finishedAt: new Date().toISOString(), assistantMessageId: message?.id || null, note });
  task.status = status === 'review' ? 'review' : 'blocked';
  task.latestNote = note;
    task.syncRevision = (task.syncRevision || 1) + 1;
  task.updatedAt = task.execution.finishedAt;
  task.runHistory = [...(task.runHistory || []), { ...task.execution, usage:task.acceptance.team?.usage || task.acceptance.usage }].slice(-20);
}
export function recoverTaskRuns(state, traces = new Map()) {
  for (const task of state.tasks || []) {
    if (task.status !== 'running') continue;
    if (task.execution?.runId) {
      finishTaskRun(state, { runId: task.execution.runId }, { error: interruptedByRestart() });
    } else {
      task.status = 'blocked';
      task.syncRevision = (task.syncRevision || 1) + 1;
      task.updatedAt = new Date().toISOString();
      task.latestNote = '上次执行未留下完整记录。请检查已有结果后重试。';
    }
  }
  for (const run of state.chatRuns || []) {
    if (!closeTurn(run, 'restart', {errorCode:'SERVER_RESTARTED'})) continue;
    finishPartialImageReply(state, run);
    attachToolTrace(state, run, traces.get(run.runId), 'interrupted');
  }
}
/**
 * At start: closes what a crash or a kill left open and writes into each conversation which of its calls ran
 * and which may have run, so that the next turn does not repeat them. Nothing is started again. The same
 * transaction closes the run, so a second recovery finds nothing to add.
 */
export async function recoverInterruptedRuns(state, { home }) {
  const open = (state.chatRuns || []).filter(run => run.status === 'running');
  const texts = await Promise.all(open.map(run => readToolTraceText({ runId: run.runId, home }, { status: 'interrupted' })
    .catch(error => { recordFailure('chat:tool-trace', error); return ''; })));
  recoverTaskRuns(state, new Map(open.map((run, index) => [run.runId, texts[index]])));
}
