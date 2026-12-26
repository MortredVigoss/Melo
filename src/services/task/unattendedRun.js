import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { createRequestContext } from '../../runtime/requestContext.js';
import { createRunBudget } from '../../runtime/runBudget.js';
import { approveCommand, claimDueRun, claimRun, pauseTask, resumeTask, settleRun, taskError, taskVersion } from '../../reminders/taskRecord.js';
import { commandInputs } from '../../safety/commandInputs.js';
import { createUnattendedAuthority } from '../../safety/unattended.js';
import { createChatRecord } from '../../state/conversation.js';
import { updateStateAtomically } from '../../state/stateStore.js';
import { sendChatMessage } from '../chat/sendChatMessage.js';
import { chatBusy, holdChat } from '../chat/turnScheduler.js';
import { chatWorkspacePath } from '../workspace/toolWorkspace.js';
import { closingError, liveRunsFor } from '../../runtime/liveRuns.js';

/**
 * Runs stored tasks while nobody is there. A run is an ordinary chat turn in the
 * task's own conversation, with the task's allowance as its budget and
 * safety/unattended.js in place of the approval cards.
 *
 * Whoever decides that it is time calls `run`. One task never runs twice at once,
 * and a run that was cut off is not repeated (reminders/taskRecord.js). While
 * another turn has the task's conversation, a run is refused before it is taken.
 */
export function createUnattendedRunner({ home, store, send = sendChatMessage, update = updateStateAtomically }) {
  const active = new Set();
  let stopping = false;
  // The real path, as the file tools and the shell see the folder.
  const folder = async task => chatWorkspacePath(await realpath(home), task.chatId);

  // Only expose changed file names and an opaque snapshot to the page. Recheck
  // the inputs inside the write queue, and again at actual execution as usual.
  const inputVersion = (task, command, inputs) => createHash('sha256')
    .update(JSON.stringify([taskVersion(task), command, inputs])).digest('hex');

  async function reviewCommand(task, command) {
    try {
      const inputs = await commandInputs(command, await folder(task));
      const previous = task.commands.find(row => row.command === command);
      const before = new Map(previous?.inputs), after = new Map(inputs);
      const files = [...new Set([...before.keys(), ...after.keys()])].filter(name => before.get(name) !== after.get(name));
      return { status: !previous ? 'missing' : files.length ? 'changed' : 'allowed',
        files, version: inputVersion(task, command, inputs) };
    } catch { return { status: 'unavailable' }; }
  }

  async function openConversation(task) {
    await update(state => {
      if (state.chats.some(chat => chat.id === task.chatId)) return state;
      state.chats.unshift({ ...createChatRecord({ mode: 'chat', projectId: null, agentId: task.agentId }), id: task.chatId, title: task.title });
      return state;
    }, { home });
  }

  async function stored(taskId) {
    const task = (await store.tasks()).find(row => row.id === taskId);
    if (!task) throw taskError('TASK_NOT_FOUND', 'Task not found.');
    return task;
  }

  async function perform(taskId, options) {
    const hold = holdChat({ home, chatId: (await stored(taskId)).chatId });
    if (!hold) throw taskError('CHAT_BUSY', 'The conversation of this task is still in use.');
    try { return await performIn(hold, taskId, options); } finally { hold.release(); }
  }

  async function performIn(hold, taskId, { signal, due, onStart, stop }) {
    let run, live = null;
    const task = await store.changeTask(taskId, (record, now) => { run = (due ? claimDueRun : claimRun)(record, now); });
    onStart?.();
    const budget = createRunBudget({ overrides: { maxTotalTokens: run.reserved, maxInputTokens: run.reserved, maxToolCalls: task.limits.toolCalls, deadlineMs: task.limits.runMs } });
    let authority = null, receipt = null, failure = null, work = null;
    try {
      authority = createUnattendedAuthority({ root: await folder(task), commands: task.commands });
      await openConversation(task);
      const base = createRequestContext({ home, chatId: task.chatId, requestId: run.requestId, signal, budget });
      // In the list of everything that runs, with its stop button and its notification.
      live = liveRunsFor(home).open({ kind: 'task', runId: base.runId, requestId: base.requestId, chatId: task.chatId, title: task.title, language: base.interfaceLanguage, stop });
      signal.throwIfAborted();
      const context = Object.freeze({ ...base, hold, onWork: turn => { work = turn; },
        // Pictures cost money even where the provider makes them inside its own reply.
        unattended: authority, requestToolPolicy: Object.freeze({ mediaUnconfirmed: true }) });
      receipt = await send({ chatId: task.chatId, content: task.prompt, agentId: task.agentId, background: true, preserveSelection: true, context, signal,
        // Only shows the steps. Nobody is asked anything: the authority above answers.
        sseEmitter: live.emit });
    } catch (error) { failure = error; }
    // A stopped turn may still be ending the step in hand; the run is over when that is.
    await work?.catch(() => {});
    const metadata = receipt?.assistantMessage?.metadata;
    const outcome = failure ? signal.aborted ? stopping ? 'interrupted' : 'cancelled' : 'failed'
      : metadata?.executionError ? 'failed' : metadata?.completion?.outcome || receipt?.outcome || 'unverified';
    const { inputTokens, rawInputTokens = inputTokens, outputTokens = 0 } = budget.used;
    let settled = null;
    try {
      settled = await store.changeTask(taskId, (record, now) => settleRun(record, { requestId: run.requestId, outcome, limitReason: metadata?.completion?.limitReason, tokens: rawInputTokens + outputTokens,
        waiting: authority?.waiting() || [], error: failure?.message || metadata?.executionError || null }, now));
    } finally {
      live?.finish({ error: failure, result: receipt, failed: !settled || ['failed', 'blocked', 'budget_exhausted'].includes(outcome),
        partial: ['partial', 'unverified'].includes(outcome), needsUser: settled?.status === 'waiting', stopped: ['cancelled', 'interrupted'].includes(outcome) });
    }
    return { requestId: run.requestId, chatId: task.chatId, outcome, waiting: authority?.waiting() || [], assistantMessage: receipt?.assistantMessage || null };
  }

  return {
    /** Resolves when the run has ended and is recorded, whatever its outcome. Rejects when the task may not run now. `due` takes the run that its schedule calls for. `onStart` is told once the run is recorded as taken. */
    async run(taskId, { signal, due = false, onStart } = {}) {
      if (stopping) throw taskError('RUNNER_STOPPED', 'Melo is closing.');
      const controller = new AbortController();
      const work = perform(taskId, { signal: AbortSignal.any([controller.signal, signal].filter(Boolean)), due, onStart, stop: reason => controller.abort(reason) });
      const entry = { controller, work };
      active.add(entry);
      try { return await work; } finally { active.delete(entry); }
    },
    /** null when the task's conversation is free, otherwise a promise for the moment to look again. */
    busy: task => chatBusy({ home, chatId: task.chatId }),
    /** The user approved this exact command, in the task's own folder as it is now. */
    reviewCommand,
    async approveCommand(taskId, command, expected) {
      if (typeof command !== 'string' || !command.trim()) throw taskError('INVALID_COMMAND', 'A command is required.');
      return store.changeTask(taskId, async (record, now) => {
        const inputs = await commandInputs(command, await folder(record));
        // Only creation on the original card comes without a separate page snapshot.
        if (expected !== undefined && inputVersion(record, command, inputs) !== expected) {
          throw taskError('COMMAND_CHANGED', 'The task or its files changed. Review the latest version.');
        }
        approveCommand(record, { command, inputs }, now);
      });
    },
    /** The user looked at what waited, or at the pause, and lets the task run again. */
    resume: taskId => store.changeTask(taskId, resumeTask),
    pause: taskId => store.changeTask(taskId, pauseTask),
    async stop() {
      stopping = true;
      for (const { controller } of active) controller.abort(closingError());
      await Promise.allSettled([...active].map(({ work }) => work));
    },
  };
}
