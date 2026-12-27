import { closeTurn, recordedReply } from '../chat/turnState.js';
import { finishPartialImageReply, verifyInterruptedReply } from '../chat/imageTurnState.js';
import { buildTaskAcceptance } from './taskAcceptance.js';
import { attachToolTrace, readToolTrace } from '../chat/toolTraceReplay.js';
import { recordFailure } from '../../runtime/failureCounters.js';

/** What a task says when Melo ended under it, by a quit as well as by a crash. */
export const interruptedByRestart = () => new Error('Melo 重启导致执行中断。请检查已有修改，再继续修复；不会自动重复操作。');
// Task state follows a real chat turn. A model reply is evidence for review,
// never proof that the user's acceptance criteria have been met.
export function beginTaskRun(state, context) {
  const claims = state.tasks?.filter(t => t.execution?.requestId === context.requestId && t.execution.chatId === context.chatId) || [];
  if (claims.length > 1) throw new Error('任务请求标识冲突，请核对任务记录。');
  const [task] = claims;
  if (!task) return;
  if (task.execution.status !== 'prepared') throw new Error('此任务已有执行记录，请先检查结果再重试。');
  Object.assign(task.execution, { status: 'running', runId: context.runId, startedAt: context.startedAt });
  task.status = 'running';
  task.syncRevision = (task.syncRevision || 1) + 1;
  task.updatedAt = context.startedAt;
  task.lastRunAt = context.startedAt;
  task.runCount = (task.runCount || 0) + 1;
}
export function finishTaskRun(state, context, result = {}) {
  if (!context.runId) return;
  const claims = state.tasks?.filter(({execution:e}) => e?.runId === context.runId && e.status === 'running' &&
    (!context.chatId || context.chatId === e.chatId) && (!context.requestId || context.requestId === e.requestId)) || [];
  if (claims.length === 1) settleTask(claims[0],result);
}

function settleTask(task, {message,error,cancelled = false}) {
  task.execution.pendingApprovals = {};
  task.acceptance = buildTaskAcceptance(message);
  const completion = message?.metadata?.completion;
  const failed = !message || !!error || !!message.metadata?.executionError ||
    (completion != null && completion.outcome !== 'completed') || task.acceptance.failures.length > 0;
  const status = cancelled || completion?.outcome === 'cancelled' ? 'cancelled' : failed ? 'failed' : 'review';
  const note = message?.content || error?.message || '执行中断，请检查记录后继续。';
  Object.assign(task.execution, { status, finishedAt: new Date().toISOString(), assistantMessageId: message?.id || null, note });
  task.status = status === 'review' ? 'review' : 'blocked';
  task.latestNote = note;
  task.syncRevision = (task.syncRevision || 1) + 1;
  task.updatedAt = task.execution.finishedAt;
  task.runHistory = [...(task.runHistory || []), { ...task.execution, usage:task.acceptance.team?.usage || task.acceptance.usage }].slice(-20);
}
export async function recoverTaskRuns(state, home, traces = new Map()) {
  // Only a unique committed reply in this conversation can restore review
  // readiness. Never perform the work again to fill a gap in the record.
  for (const task of state.tasks || []) {
    const execution = task.execution;
    if (execution?.status !== 'running') {
      if (task.status !== 'running') continue;
      if (execution) {
        execution.pendingApprovals = {};
        if (['prepared','review'].includes(execution.status)) execution.status = 'failed';
      }
      task.status = 'blocked';
      task.syncRevision = (task.syncRevision || 1) + 1;
      task.updatedAt = new Date().toISOString();
      task.latestNote = '上次执行未留下完整记录。请检查已有结果后重试。';
      continue;
    }
    const {chatId, requestId, runId} = execution;
    const candidates = runId && chatId && requestId ? (state.chatRuns || []).filter(r =>
      r.chatId === chatId && r.requestId === requestId) : [];
    const run = candidates.length === 1 && candidates[0].runId === runId ? candidates[0] : null;
    const chat = state.chats?.find(c => c.id === chatId);
    const unique = !state.tasks.some(t=>t!==task && t.execution?.runId===runId) &&
      !state.chatRuns?.some(row=>row!==run && row.runId===runId);
    const reply = unique && chat && run?.status === 'completed' && !run.errorCode &&
      (!execution.assistantMessageId || execution.assistantMessageId === run.assistantMessageId) &&
      recordedReply(chat,run);
    if (reply && reply.metadata?.completion?.outcome === 'completed' &&
        reply.metadata.runId === runId && reply.metadata.turnRequestId === requestId &&
        (!reply.metadata.imageDelivery || reply.metadata.imageDelivery.status === 'completed')) {
      settleTask(task,{message:reply});
    } else {
      settleTask(task,{cancelled:run?.status==='cancelled',
        error:interruptedByRestart()});
    }
  }
  for (const run of state.chatRuns || []) {
    if (closeTurn(run, 'restart', {errorCode:'SERVER_RESTARTED'})) {
      if (home) await verifyInterruptedReply(state,run,home);
      finishPartialImageReply(state,run);
      if (run.runId && !state.chatRuns.some(row=>row!==run&&row.runId===run.runId))
        attachToolTrace(state,run,traces.get(run.runId),'interrupted');
    }
  }
}

/**
 * At start: closes what a crash or a kill left open and writes into each conversation which of its calls ran
 * and which may have run, so that the next turn does not repeat them. Nothing is started again. The same
 * transaction closes the run, so a second recovery finds nothing to add.
 */
export async function recoverInterruptedRuns(state, { home }) {
  const open = (state.chatRuns || []).filter(run => run.status === 'running');
  const traces = await Promise.all(open.map(run => readToolTrace({ runId: run.runId, home }, { status: 'interrupted' })
    .catch(error => { recordFailure('chat:tool-trace', error); return null; })));
  await recoverTaskRuns(state, home, new Map(open.map((run, index) => [run.runId, traces[index]])));
}
