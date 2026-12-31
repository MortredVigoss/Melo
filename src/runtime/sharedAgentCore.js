import { isAbsolute, relative, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { toolCallFingerprint } from '../agents/repeatGuard.js';
import { turnStopReply } from '../../shared/agent/turn.js';
import { dispatchPlan } from '../../shared/agent/dispatchPlan.js';
import { tracedStart, tracedAdvance } from '../../shared/agent/trace.js';
import { traceEvent, currentLoopTrace } from './loopTrace.js';
import { completionObservation, completionResult } from '../../shared/agent/completion.js';
import { startGoal, amendGoal, goalText, goalSnapshot, goalCandidate, goalReviewRequest, reviewGoal, stopGoal, askedGoal, goalOperation } from '../../shared/agent/goal.js';
import { askedQuestion, questionReply } from '../../shared/agent/askUser.js';
import { isDeliveryLimit } from '../../shared/agent/limitDelivery.js';
import { callEffect, interruptionCode } from '../../shared/agent/toolEffects.js';
import { toolSettlement } from '../../shared/agent/turnLifecycle.js';
import { reducerClock } from './userWait.js';
import { currentRequestContext } from './requestScope.js';

// A host-only envelope. Never copy the free-form tool output, arguments or
// external service fields into the trusted completion receipt.
function hostReceipt(name,result,admitted,started) {
  const meta = result?.meta || {};
  const replayed = admitted && meta.replayed === true;
  const file = name === 'file_write' || name === 'file_edit';
  const status = meta.operationStatus;
  // A recycle-bin entry is shared by the delete and its later restore. Only
  // the executor's invocation ID can identify retransmissions across tools.
  const operationId = meta.taskOperationId || (file ? meta.backupOperationId : undefined);
  const { receipt } = toolSettlement({operationId, status, replayed, ok:result?.ok, started:admitted && started,
    code:interruptionCode(result), refused:!admitted || (!started && meta.denied),
    partial:!result?.ok && Boolean(meta.removed?.length || meta.restored?.length),
    uncertain:meta.outcome==='uncertain'||result?.error==='OPERATION_UNCERTAIN'||result?.error==='ALREADY_ATTEMPTED'});
  // An ordinary command exit can be an answer even when its exit code is nonzero.
  const inferred = (receipt.outcome==='failed' && status!=='failed') ||
    (receipt.outcome==='succeeded' && !replayed && status!=='completed');
  const outcome = inferred ? undefined : receipt.outcome;
  return {operationId,outcome,replayed,...(file ? {verified:meta.verified,readBack:meta.readBack,
    verification:meta.verification,bytes:meta.bytes,fileVersion:meta.fileVersion} : {})};
}

// File receipts use absolute paths. Keep the full original identity and
// add a workspace-relative identity only for paths inside this workspace.
function fileResults(name, meta, workspacePath) {
  function identities(path) {
    if (typeof path !== 'string') return [];
    if (!workspacePath || !isAbsolute(path)) return [path];
    const local = relative(workspacePath,path);
    return local && local !== '..' && !local.startsWith('..'+sep) && !isAbsolute(local) ? [path,local] : [path];
  }
  if (name === 'file_move' && (meta?.src || meta?.dst)) {
    return { fileSources: identities(meta.src), fileTargets: identities(meta.dst) };
  }
  if (['file_write','file_edit','file_mkdir'].includes(name) && (meta?.lexicalPath || meta?.path)) {
    return { fileTargets: [...identities(meta.lexicalPath), ...identities(meta.path)] };
  }
  if (name !== 'file_delete' && name !== 'file_restore') return {};
  const [done, skipped] = name === 'file_delete' ? ['removed','failed'] : ['restored','skipped'];
  const paths = value => Array.isArray(value) ? value : [];
  return { [done]: paths(meta?.[done]).flatMap(identities),
    [skipped]: paths(meta?.[skipped]).flatMap(row => identities(row?.path).map(path => ({path}))) };
}

/** Node Host for the same reducer packaged for Android / iOS. */
export function createCoreTurn({ runId = currentLoopTrace()?.context.runId || randomUUID(), turnId = randomUUID(), allowedTools, limits, budget, workspacePath, goal, messages = [], interpretation = null, tools = [], hostToolSchemas = true, clock = reducerClock(budget || currentRequestContext()?.budget) }) {
  const initial = tracedStart({ runId, turnId, allowedTools, limits: { ...limits, finalReport: typeof goal === 'string' }, hostToolSchemas, now: clock() });
  let { state, control } = initial;
  const observe = events => { for (const event of events) traceEvent(event.type, event.data, event.payload, { round: event.round, ...(event.spanId ? { spanId: runId + ':' + event.spanId, parentSpanId: runId } : {}) }); };
  observe(initial.events);
  const extend = () => {
    if (state.status === 'running' && !state.draining && Number.isFinite(budget?.deadlineAt) && budget.deadlineAt > state.deadline && budget.deadlineAt > clock()) {
      const extension = tracedAdvance(state, { type: 'extend-deadline', runId, turnId, deadline: Math.ceil(budget.deadlineAt) }, clock());
      ({ state, control } = extension); observe(extension.events);
    }
  };
  const advance = event => {
    if (event.type !== 'request') extend();
    const now = clock();
    // Once the deadline is reached the reducer owns terminal handling,
    // including draining receipts. A live pending request must stay pending.
    if (event.type === 'request' && event.command?.action === 'wait' && now < state.deadline)
      throw Object.assign(new Error('A model request is already pending.'), { code: event.command.reason });
    const next = tracedAdvance(state, event, now);
    ({ state, control } = next);
    observe(next.events);
  };
  const observations = [];
  let task = typeof goal === 'string' ? startGoal(goal, runId, messages, interpretation) : null;
  let candidateReply = '', candidateRevision = 0;
  const declaration = name => tools.find(tool => tool.id === name || tool.functionName === name) || {};
  // The same refinement the host's effect ledger applies (turnEffects.js): a tool with an unknown effect
  // may say that this call only reads (`ls`, `git status`). Without it the reducer treated a repeated
  // listing as a repeated write and refused it after a correction.
  // A project check (tests, build, lint: checkCommand.js) refines to `compute`: running it again after
  // an edit is expected and repeats nothing outside the project (coding plan 2026-11-28, P0-3).
  const effectOf = call => {
    return callEffect(call.name, call.arguments, declaration(call.name));
  };
  // The repeat-failure guard refuses a call that failed twice with the same arguments. A check that
  // failed twice was refused a third time even after the code had been changed in between, which ends
  // the ordinary edit-and-test cycle. A check's fingerprint therefore names how many writes this turn
  // has seen (its own and, through feedback, its members'): after a change it is a new call, and
  // without one it is still refused.
  let writes = 0, writtenDelivered = false;
  const fingerprintOf = call => toolCallFingerprint(call.name, call.arguments) +
    (declaration(call.name).checkFor?.(call.arguments) === true ? `#after-${writes}-writes` : '');
  // What the model is told when the reducer refuses a call; the bare code left it guessing.
  const refusal = code => ({
    ALREADY_EXECUTED: 'This exact operation already succeeded earlier in this task and was not run again. Use its earlier result.',
    ALREADY_ATTEMPTED: 'This exact operation was already attempted in this task and its outcome is not known. It was not run again: inspect what it did before deciding.',
    INVALID_TOOL_ARGUMENTS: 'The arguments do not match the parameters of this tool. Nothing was run.',
  })[code] || '';
  return {
    progress(args, evaluationMode) {
      task = goalOperation({ action: 'progress', state: task, progress: args, observations, evaluationMode,
        resourceUse: { elapsedMs: budget ? budget.now() - budget.startedAt : 0, toolCalls: budget?.used?.toolCalls || 0, inputTokens: budget?.used?.inputTokens || 0 } });
      return goalOperation({ action: 'progressResult', state: task });
    },
    get goalState() { return task; },
    get observations() { return observations; },
    acceptDelivery(value) { task = value; },
    goalReply(reply, locale) { return task ? goalOperation({ action: 'reply', state: task, reply, locale }) : reply; },
    receipt(goal, reply, terminalReason = this.reason) { return completionResult({ goal: task ? goalText(task) : goal, reply, terminalReason, observations, task: goalSnapshot(task) }); },
    next(stage, facts = {}) {
      const result = dispatchPlan(control, { ...facts, stage, checking: task?.phase === 'checking',
        repair: task?.phase === 'working' && task.reviewReused === true });
      traceEvent('loop.command', { stage, action: result.action, reason: result.reason, round: control.rounds, sequence: result.sequence });
      return result;
    },
    // Read-only compatibility for callers that explicitly consume the
    // reducer's one tool-free final report at a round boundary.
    get reporting() {
      return control.awaiting ? state.requestMode === 'report' :
        !state.reportIssued && this.next('round').action === 'deliver';
    },
    inheritRisk(member, reply) {
      if (task) task = goalOperation({ action: 'inheritRisk', state: task, member, reply });
    },
    /** A risky proposal with buttons takes the same review path as prose. */
    ask(args, written = '') {
      const asked = askedQuestion(args, { worked: observations.some(row => row.executed && !row.earlier), written });
      if (!asked.ok) return asked;
      const reply = questionReply(written, asked.choices);
      if (task) task = askedGoal(task, reply, observations, asked.choices);
      candidateReply = reply;
      candidateRevision = task?.revision || 0;
      if (!this.checking) advance({ type: 'complete', runId, turnId });
      traceEvent('goal.updated', { asked: true }, goalSnapshot(task));
      return { ...asked, reply };
    },
    /** Goes on with what was done before the question that the user has now answered. */
    resume(work) {
      if (work.risk) this.inheritRisk(work.risk);
      observations.push(...work.observations);
      advance({ ...work.effects, type: 'inherit-effects', runId, turnId });
    },
    /** The host itself asks the Agent to go on (goal.js `unfinished`); no other model is asked about it. */
    get repairPending() { return this.next('candidate').action === 'repair'; },
    get repairFeedback() { return task?.feedback || ''; },
    get checking() { return this.next('candidate').action === 'review'; },
    /** The answer was corrected: only the points the reviewer had raised are looked at, and nothing has to be looked up. */
    get recheck() { return task?.phase === 'checking' && !task.independentReview?.inherited && !!task.independentReview?.doubts; },
    get repairing() { return state.repairing; },
    /** Whether this turn may use the tool at all. */
    offers(id) { return allowedTools.includes(id); },
    get candidateReply() { return candidateReply; },
    /** The last answer the Agent has written for the request as it stands now. When the turn ends before a
     *  newer one, this is what the user gets. An amendment makes it an answer to an older request. */
    get pendingCandidate() { return task && task.revision === candidateRevision ? candidateReply : ''; },
    get task() { return goalSnapshot(task); },
    amend(text, reading) { if (task) task = amendGoal(task, text, reading); traceEvent('goal.updated', {}, goalSnapshot(task)); },
    candidate(reply, { nativeSearch = false, context = {}, offeredTools = [], excludedTools = [], reviewer = false, member = null } = {}) {
      candidateReply = reply; candidateRevision = task?.revision || 0;
      if (!task) return false;
      const excluded = new Set(excludedTools);
      task = goalCandidate(task, { reply, observations, reviewer, member, context,
        tools: [...allowedTools, ...offeredTools, ...(nativeSearch ? ['native_web_search'] : [])].filter(id => !excluded.has(id)) });
      if (task.reviewReused) traceEvent('goal.check', { reused: true }, goalSnapshot(task));
      return this.checking;
    },
    reviewRequest(tokens) { return goalReviewRequest(task, observations, tokens); },
    review(text) { task = reviewGoal(task, text); traceEvent('goal.check', {}, goalSnapshot(task)); return task; },
    /** What a verdict would mean for the waiting answer, or null when the text is no verdict. Keeps nothing. */
    judgeReview(text) { const judged = reviewGoal(task, text); return judged.independentReview?.status === 'unavailable' ? null : judged; },
    get urgent() { return task?.urgent === true; },
    markUrgent() { if (task) task = goalOperation({ action: 'urgent', state: task }); },
    /** No reviewer for this answer: it is delivered as it is, with a note. */
    stopReview() { if (task) task = stopGoal(task, observations); traceEvent('goal.updated', { reviewer: 'unavailable' }, goalSnapshot(task)); return task; },
    /** The turn cannot go on, and the Agent had already written an answer: that one is delivered. '' when there is none. */
    deliverWritten() {
      const written = this.pendingCandidate;
      if (!written) return '';
      task = stopGoal(task, observations); traceEvent('goal.updated', { stopped: true }, goalSnapshot(task));
      writtenDelivered = true;
      return written;
    },
    /** The turn was stopped (the same failure again and again, no progress …): the answer already written, or
     *  the host's own sentence about the stop. At a limit the delivery (runLimitDelivery) decides. */
    stopReply(text = '', locale) { return (state.status === 'blocked' && !isDeliveryLimit(state.reason) && this.deliverWritten()) || this.reply(text, locale); },
    observeNative(event) {
      if (event?.name !== 'native_web_search' || event.status !== 'completed') return false;
      const counted = state.awaitingModel && state.status === 'running' && !state.nativeRound;
      if (counted) advance({ type: 'hosted-call', runId, turnId });
      const id = String(event.id || 'native-search');
      if (!observations.some(row => row.id === id)) observations.push(...completionObservation({ id, name: 'web_search', ok: true, executed: true, output: event.output, sources: event.sources || [] }));
      return counted;

    },
    get status() { return state.status; },
    get effects() { return { successful: [...(state.successfulEffects || [])], uncertain: [...(state.uncertainEffects || [])] }; },
    get routingProgress() { return { rounds: state.rounds, failures: state.errors, stopped: state.status !== 'running', pendingEffects: state.pending.length > 0 || state.awaitingModel }; },
    /** Why the turn ended without an answer. A written one that was delivered is how it ended. */
    get reason() { return writtenDelivered ? '' : state.reason; },
    reply(text = '', locale) { return turnStopReply(state.reason, text, locale); },
    rejectionResult(callId) {
      const code = state.rejections?.[callId] || 'TOOL_NOT_PERMITTED';
      return state.rejectionResults?.[callId] || { ok: false, error: code, output: [`Tool request rejected by the shared loop policy: ${code}`, refusal(code)].filter(Boolean).join('. ') };
    },
    results(pairs) {
      for (const { call, result } of pairs) {
        // A denial arriving after dispatch cannot make the effect retryable.
        const started = result?.meta?.executionStarted === true ||
          (result?.meta?.executionStarted !== false && !result?.meta?.denied);
        const admitted = (state.draining || state.permitted).includes(call.id);
        if (admitted && ['agent', 'delegate'].includes(call.name)) this.inheritRisk(result?.meta?.completion?.task);
        const receipt = hostReceipt(call.name,result,admitted,started);
        const files = admitted && (started || receipt.replayed) ? fileResults(call.name, result?.meta, workspacePath) : {};
        const executed = admitted && started && !receipt.replayed && (result?.ok === true || Boolean(files.removed?.length || files.restored?.length));
        const effect = effectOf(call);
        // Rejected proposals carry no source material. Their denial must still
        // reach the model so it can acknowledge a changed request.
        if (executed || receipt.replayed || receipt.outcome === 'partial') {
          const source = declaration(call.name);
          currentRequestContext()?.turnMaterials?.observe(source.id ? source : call.name, call.arguments);
        }
        if (executed && !['read', 'compute'].includes(effect)) writes += 1;
        // A note to the host is neither evidence nor work: an answer after it is judged like one without tools.
        if (!result?.meta?.bookkeeping) observations.push(...completionObservation({ id: call.id, name: call.name, ok: result?.ok, executed, receipt,
          deduplicated: state.rejections?.[call.id] === 'ALREADY_EXECUTED',
          code: state.rejections?.[call.id] || result?.error || result?.meta?.code || result?.code,
          output: result?.output, arguments: call.arguments, declaration: { effect }, data: { ...files, url: result?.meta?.canonicalUrl || result?.meta?.url, reading:result?.meta?.reading,truncated:result?.meta?.truncated, text: call.name === 'fetch_url' ? String(result?.output || '').replace(/\n\n\[source:[\s\S]*$/u, '') : '' }, sources: result?.completionSources || result?.meta?.contentItems || [] }));

        if (state.status !== 'running') continue;
        const progressKey = createHash('sha256').update(JSON.stringify([call.name, toolCallFingerprint(call.name, call.arguments), result?.status, result?.output])).digest('hex');
        advance({ type: 'result', runId, turnId, callId: call.id, ok: result?.ok === true, code: interruptionCode(result) || result?.code || result?.meta?.code, error: result?.error, ...(!started || receipt.replayed ? { executionStarted: false } : {}), ...(receipt.outcome==='uncertain' && {outcomeUnknown:true}), output: String(result?.output || '').slice(0, 500), progressKey });
      }
      return state.status;
    },
    rejection(callId) { return state.rejections?.[callId] || 'TOOL_NOT_PERMITTED'; },
    permits(callId) { return control.permits.includes(callId); },
    update(type, fields = {}) {
      if (type === 'request') {
        extend();
        const command = this.next('round');
        const kind = command.action === 'review' ? 'check' : command.action === 'deliver' ? 'delivery' : 'tools';
        fields = { ...fields, command, kind };
      }
      if (type === 'calls') fields = { ...fields, calls: fields.calls.map(call => ({ ...call, effect: effectOf(call), fingerprint: fingerprintOf(call) })) };
      if (type === 'feedback' && (fields.successfulEffects?.length || fields.uncertainEffects?.length)) writes += 1;
      advance({ ...fields, type, runId, turnId });
      return state.status;
    },
  };
}
