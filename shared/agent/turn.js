import { resolveReplyLocale } from './locale.js';
import { runtimeMessage, stopReasonText } from './runtimeMessages.js';
import { COMMON_TOOLS, validateCommonTool } from './tools.js';
import { AGENT_LOOP_CONTRACT, fillTemplate } from './loopContract.js';
import { createRepeatGuard, toolCallFingerprint } from './repeatGuard.js';
import { replacementTarget, toolEffect } from './toolEffects.js';
import { mixedQuestion } from './askUser.js';
import { toolSettlement } from './turnLifecycle.js';

// Portable turn state. All time and identity come from the owning Host.
export const CORE_VERSION = 1;
export const SCHEDULE_VERSION = 1;

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function identity(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 256;
}

export function startTurn({ runId, turnId, allowedTools = [], now, limits = {}, hostToolSchemas = false }) {
  if (!identity(runId) || !identity(turnId) || !Number.isFinite(now)) fail('INVALID_TURN', 'Invalid turn identity or clock.');
  const bounded = (key, fallback, max) => Number.isInteger(limits[key]) && limits[key] > 0 && limits[key] <= max ? limits[key] : fallback;
  const guardCount = (key, fallback, max) => Number.isSafeInteger(limits[key]) && limits[key] > 0 ? Math.min(limits[key], max) : fallback;
  return {
    version: CORE_VERSION, sequence: 0, runId, turnId, status: 'running', startedAt: now, lastNow: now, successfulEffects: [], repairing: false,
    deadline: now + bounded('timeoutMs', AGENT_LOOP_CONTRACT.budget.deadlineMs, Number.MAX_SAFE_INTEGER - now),
    limits: { ...(limits.finalReport === true ? { finalReport: true } : {}), rounds: Number.isFinite(limits.rounds) ? Math.max(0, Math.min(AGENT_LOOP_CONTRACT.guardLimits.maxRounds, Math.floor(limits.rounds))) : AGENT_LOOP_CONTRACT.loop.maxIterations, callsPerRound: bounded('callsPerRound', AGENT_LOOP_CONTRACT.loop.maxCallsPerResponse, AGENT_LOOP_CONTRACT.loop.maxCallsPerResponse), errors: guardCount('errors', AGENT_LOOP_CONTRACT.guardLimits.consecutiveErrors, AGENT_LOOP_CONTRACT.guardLimits.maxConsecutiveErrors), stagnant: guardCount('stagnant', AGENT_LOOP_CONTRACT.guardLimits.stagnantRounds, AGENT_LOOP_CONTRACT.guardLimits.maxStagnantRounds) },
    allowedTools: [...new Set(allowedTools.filter(identity))], successfulTools: [], pendingTools: {}, rounds: 0, awaitingModel: false,
    hostToolSchemas: hostToolSchemas === true, failures: [], pendingFingerprints: {}, rejectionResults: {},
    callIds: [], pending: [], permitted: [], phoneTasks: [], rejections: {}, errors: 0, roundSucceeded: false, stagnant: 0, progressKeys: [], reason: null,
  };
}

// Offer one chance to change course before the configured limit. The
// caller cannot purchase extra attempts by ignoring the hint.
function warnBeforeLimit(state, errors, stagnant) {
  const kind = errors > 0 && errors === state.limits.errors - 1 ? 'errors' :
    stagnant > 0 && stagnant === state.limits.stagnant - 1 ? 'stagnant' : null;
  if (!kind || state.recoveryHints?.[kind] || state.recoveryHint) return;
  state.recoveryHints = { ...state.recoveryHints, [kind]:true };
  state.recoveryHint = { kind, message: kind === 'errors'
    ? 'Repeated failures. Inspect the latest state and change approach or report the blocker. Do not repeat an uncertain effect.'
    : 'Progress has stalled. Use new evidence or a different approach within the current budget, or report what remains.' };
}

export function advanceTurn(previous, event, now) {
  if (previous?.version !== CORE_VERSION || !identity(previous?.runId)) fail('INVALID_TURN', 'Unknown turn version.');
  if (!Number.isFinite(now) || now < previous.lastNow) fail('INVALID_CLOCK', 'The Host clock must be monotonic.');
  if (event?.runId !== previous.runId || event?.turnId !== previous.turnId) fail('TURN_MISMATCH', 'The event belongs to another turn.');
  if (previous.status !== 'running') fail('TURN_CLOSED', 'The turn has ended; late events cannot issue effects.');
  const sequence = previous.sequence ?? 0;
  if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence >= Number.MAX_SAFE_INTEGER)
    fail('INVALID_TURN', 'Invalid event sequence.');
  const state = { ...previous, sequence: sequence + 1, lastNow: now, callIds: [...previous.callIds], pending: [...previous.pending], progressKeys: [...previous.progressKeys], phoneTasks: [...(previous.phoneTasks || [])], successfulTools: [...(previous.successfulTools || [])], pendingTools: { ...previous.pendingTools }, pendingFingerprints: { ...previous.pendingFingerprints }, pendingEffects: { ...previous.pendingEffects } };
  const stop = reason => ({ ...state, status: 'blocked', reason, awaitingModel: false, pending: [], permitted: [] });
  if (event.type === 'cancel') return { ...state, status: 'cancelled', reason: 'CANCELLED', pending: [], permitted: [], awaitingModel: false };
  if (state.draining && (event.type !== 'result' || !state.pending.includes(event.callId))) fail('DEADLINE_EXCEEDED', 'Only pending receipts may drain after expiry.');
  if (event.type === 'extend-deadline') {
    if (!Number.isSafeInteger(event.deadline) || event.deadline <= now || event.deadline < state.deadline) fail('INVALID_DEADLINE', 'The Host must supply a later finite deadline.');
    return { ...state, deadline: event.deadline };
  }
  // A result is a record of something that already happened: it is kept even when it arrives at or after the
  // deadline, then the turn stops. Dropping it lost the success of a write that finished in the last moment,
  // and with it the knowledge that it must not be repeated.
  if (now >= state.deadline && !(event.type === 'result' && state.pending.includes(event.callId))) return stop('DEADLINE_EXCEEDED');
  switch (event.type) {
    case 'request':
      if (state.pending.length || state.awaitingModel) fail('PENDING_EFFECT', 'Pair every effect with a result before the next model request.');
      if (event.kind && !['tools', 'check', 'delivery'].includes(event.kind)) fail('INVALID_REQUEST_KIND', 'Unknown model request kind.');
      // Legacy reducers can still replay untagged events. Live model dispatches
      // are bound to one decision and cannot cross a turn or an intervening event.
      if ('command' in event) {
        const cmd = event.command;
        const expected = event.kind === 'check' || event.mode === 'review' ? 'review' :
          event.kind === 'delivery' || previous.rounds >= previous.limits.rounds ? 'deliver' : 'request';
        if (cmd?.version !== SCHEDULE_VERSION || cmd.runId !== previous.runId || cmd.turnId !== previous.turnId ||
          cmd.sequence !== sequence || cmd.stage !== 'round' || cmd.action !== expected)
          fail('STALE_COMMAND', 'Model command no longer matches the turn.');
      }
      // How often an answer is reviewed follows from the goal (goal.js), not from a number here.
      if (event.kind === 'check' || event.mode === 'review') {
        state.requestMode = 'review';
      } else if (event.kind === 'delivery' || state.rounds >= state.limits.rounds) {
        if (!state.limits.finalReport || state.reportIssued) return stop('ROUND_LIMIT');
        state.requestMode = 'report';
        state.reportIssued = true;
      } else {
        delete state.requestMode;
      }
      delete state.recoveryHint;
      delete state.nativeRound;
      state.awaitingModel = true;
      return state;
    case 'hosted-call': {
      if (!state.awaitingModel || ['review', 'report'].includes(state.requestMode)) return stop('UNEXPECTED_HOSTED_CALL');
      if (!state.nativeRound) {
        if (state.rounds >= state.limits.rounds) return stop('ROUND_LIMIT');
        state.rounds++; state.nativeRound = true;
      }
      state.successfulTools = [...new Set([...state.successfulTools, 'web_search'])];
      return state;
    }
    case 'calls': {
      if (!state.awaitingModel || state.pending.length) fail('UNEXPECTED_CALLS', 'No model request is awaiting calls.');
      // Hosts must suppress tool schemas AND native features on these rounds.
      // Refuse even a hallucinated call before any effect can be permitted.
      if (['review', 'report'].includes(state.requestMode)) return stop(state.requestMode === 'report' ? 'ROUND_LIMIT' : 'GOAL_CHECK_TOOLS');
      const calls = event.calls;
      if (!Array.isArray(calls) || !calls.length) fail('INVALID_BATCH', 'Invalid tool batch size.');
      const seen = new Set(state.callIds);
      for (const call of calls) {
        if (!identity(call?.id) || seen.has(call.id)) fail('DUPLICATE_CALL_ID', 'Invalid or reused tool call ID.');
        seen.add(call.id);
      }
      if (!state.nativeRound) {
        if (state.rounds >= state.limits.rounds) return stop('ROUND_LIMIT');
        state.rounds++; // A hosted call and local calls in one response are one tool round.
      }
      state.callIds = [...seen];
      state.pending = calls.map(call => call.id);
      state.pendingTools = Object.fromEntries(calls.map(call => [call.id, call.name]));
      state.roundSucceeded = false;
      const replacements = {};
      // Unknown tools still receive paired error receipts; they never get an
      // effect permit. One hallucinated name must not drop a valid sibling.
      state.rejections = {};
      state.rejectionResults = {};
      const guard = createRepeatGuard({ entries: state.failures, fingerprint: (_name, key) => key });
      // A question may change what every other call would do. Reject the
      // whole reply even when the question itself is invalid, unavailable
      // to a member, or beyond the round's admission window.
      const question = AGENT_LOOP_CONTRACT.choices.tool;
      const blockBatch = mixedQuestion(calls.map(call => call.name));
      state.permitted = calls.filter((call, index) => {
        if (blockBatch) {
          state.rejections[call.id] = 'QUESTION_MIXED';
          state.rejectionResults[call.id] = { ok: false, error: 'QUESTION_MIXED', output: question.aloneOutput,
            meta: { bookkeeping: true, executionStarted: false } };
          return false;
        }
        // A response with more calls than one round takes is no reason to end the turn: the first ones run and the
        // rest come back unrun, for the model to send in its next response.
        if (index >= state.limits.callsPerRound) {
          const output = fillTemplate(AGENT_LOOP_CONTRACT.loop.tooManyCallsTemplate, { limit: state.limits.callsPerRound });
          state.rejections[call.id] = 'TOO_MANY_CALLS'; state.rejectionResults[call.id] = { ok: false, error: 'TOO_MANY_CALLS', output }; return false;
        }
        if (!state.allowedTools.includes(call.name)) { state.rejections[call.id] = 'UNKNOWN_TOOL'; return false; }
        if (!state.hostToolSchemas && COMMON_TOOLS.some(tool => tool.name === call.name)) {
          try { validateCommonTool(call.name, call.arguments); }
          catch { state.rejections[call.id] = 'INVALID_TOOL_ARGUMENTS'; return false; }
        }
        const fingerprint = typeof call.fingerprint === 'string' && call.fingerprint ? call.fingerprint : toolCallFingerprint(call.name, call.arguments);
        // After a correction or an assignment nothing that already took effect is replayed: a completed
        // write, and equally a call whose effect is unknown (a shell command, a browser action, an
        // extension tool). The reducer cannot tell `npm test` from `echo done >> log`, and "something
        // else succeeded since" says nothing about which of the two it is: a turn that replays its
        // steps in order would pass that test at every step (2026-11-10 pre-push review). Only a call
        // the host declares read-only stays out of this ledger and may repeat.
        const effect = call.effect || toolEffect(call.name, call.arguments);
        // A declared write, like sending an invitation, is not a new
        // operation merely because the next model response used a new id.
        // Sequential device gestures can intentionally have identical args.
        // phone_use has its own goal-level guard and REPEATED_TASK result.
        const once = effect === 'write' && !['phone_action','phone_use'].includes(call.name);
        const target = replacementTarget(call.name, call.arguments);
        const previousWrite = target && state.replacements?.[target];
        const restore = previousWrite && previousWrite !== fingerprint && !Object.values(replacements).includes(target);
        if ((state.repairing || state.internalRouting || (once && !restore)) && (state.successfulEffects || []).includes(fingerprint)) { state.rejections[call.id] = 'ALREADY_EXECUTED'; return false; }
        const effectful = /^mcp[:_]/u.test(call.name) || !['read', 'compute'].includes(effect);
        // Direct unknown calls (e.g. browser paging) can be queued twice and
        // run serially. The host reserves at dispatch to block overlap and
        // any retry after interruption, including within the same batch.
        if (effectful && ((state.uncertainEffects || []).includes(fingerprint) ||
            ((state.internalRouting || effect === 'write') && Object.values(state.pendingFingerprints).includes(fingerprint)))) { state.rejections[call.id] = 'ALREADY_ATTEMPTED'; return false; }
        state.pendingFingerprints[call.id] = fingerprint;
        state.pendingEffects = { ...state.pendingEffects, [call.id]: effectful };
        const repeated = guard.check(call.name, fingerprint);
        if (repeated) { state.rejections[call.id] = repeated.error; state.rejectionResults[call.id] = repeated; return false; }
        if (call.name === 'phone_use') {
          if (typeof call.arguments?.goal !== 'string' || typeof call.arguments?.purpose !== 'string') { state.rejections[call.id] = 'INVALID_TOOL_ARGUMENTS'; return false; }
          const task = call.arguments.purpose + ':' + call.arguments.goal.trim().toLowerCase();
          if (state.phoneTasks.includes(task)) { state.rejections[call.id] = 'REPEATED_TASK'; return false; }
          if (state.phoneTasks.length >= 3) { state.rejections[call.id] = 'PHONE_TASK_LIMIT'; return false; }
          state.phoneTasks.push(task);
        }
        if (target) replacements[call.id] = target;
        return true;
      }).map(call => call.id);
      if (Object.keys(replacements).length) state.pendingReplacements = replacements;
      state.awaitingModel = false;
      return state;
    }
    case 'inherit-effects':
      if (state.pending.length || state.awaitingModel) fail('PENDING_EFFECT', 'Inherit member receipts only at an idle boundary.');
      // A turn that goes on after a question (`continued`) works alone: a write is not repeated, a command may run again.
      if (event.continued !== true) state.internalRouting = true;
      if (Array.isArray(event.successfulEffects)) state.successfulEffects = [...new Set([...(state.successfulEffects || []), ...event.successfulEffects.filter(identity)])];
      if (Array.isArray(event.uncertainEffects)) state.uncertainEffects = [...new Set([...(state.uncertainEffects || []), ...event.uncertainEffects.filter(identity)])];
      return state;
    case 'feedback':
      if (!state.awaitingModel || state.pending.length) fail('PENDING_EFFECT', 'Only an unverified model answer can receive feedback.');
      state.awaitingModel = false;
      if (event.repair === true) state.repairing = true;
      if (event.internalRouting === true) state.internalRouting = true;
      // A host that runs internal members on their own turns hands their effect
      // fingerprints back here, so a completed or uncertain write is never
      // repeated by the lead either. Hosts keeping members inline pass nothing.
      if (Array.isArray(event.successfulEffects)) state.successfulEffects = [...new Set([...(state.successfulEffects || []), ...event.successfulEffects.filter(identity)])];
      if (Array.isArray(event.uncertainEffects)) state.uncertainEffects = [...new Set([...(state.uncertainEffects || []), ...event.uncertainEffects.filter(identity)])];
      return state;
    case 'result': {
      if (!state.pending.includes(event.callId)) fail('UNKNOWN_RESULT', 'The result has no pending call in this turn.');
      if (typeof event.ok !== 'boolean') fail('INVALID_RESULT', 'A tool result must report success explicitly.');
      state.pending = state.pending.filter(id => id !== event.callId);
      const toolName = state.pendingTools[event.callId];
      const permitted = (state.draining || state.permitted).includes(event.callId);
      const result = toolSettlement({started: permitted && event.executionStarted !== false,
        ok:event.ok, code:event.code, error:event.error, uncertain:event.outcomeUnknown === true});
      const executed = result.executed && result.receipt.outcome === 'succeeded';
      if (permitted) {
        // Even without routing, an interrupted effect may already have happened.
        if (result.hold && state.pendingEffects?.[event.callId]) {
          state.uncertainEffects = [...new Set([...(state.uncertainEffects || []), state.pendingFingerprints[event.callId]])];
        }
        if (executed && state.pendingEffects?.[event.callId]) state.successfulEffects = [...new Set([...(state.successfulEffects || []), state.pendingFingerprints[event.callId]])];
        const guard = createRepeatGuard({ entries: state.failures, fingerprint: (_name, key) => key });
        guard.record(toolName, state.pendingFingerprints[event.callId], { ok: event.ok, code: event.code, error: event.error, output: event.output });
        state.failures = guard.entries;
      }
      const target = state.pendingReplacements?.[event.callId];
      if (target && permitted && event.executionStarted !== false) {
        state.replacements = { ...state.replacements, [target]: executed ? state.pendingFingerprints[event.callId] : null };
      }
      if (!state.pending.length) delete state.pendingReplacements;
      delete state.pendingFingerprints[event.callId];
      delete state.pendingEffects[event.callId];
      if (executed && toolName && !state.successfulTools.includes(toolName)) state.successfulTools.push(toolName);
      delete state.pendingTools[event.callId];
      state.roundSucceeded = state.roundSucceeded || (event.ok && permitted);
      // A search the provider ran in the same response is a success of this round, too.
      if (!state.pending.length) state.errors = state.roundSucceeded || state.nativeRound ? 0 : state.errors + 1;
      if (event.ok && permitted && typeof event.progressKey === 'string' && event.progressKey.length <= 256 && event.progressKey) {
        // A round with one new observation made progress, regardless of
        // sibling order. A host-only catalog update can advance the loop
        // without attesting that an external operation ran.
        if (!state.progressKeys.includes(event.progressKey)) {
          state.progressKeys.push(event.progressKey);
          state.batchProgress = true;
        } else state.batchProgress ??= false;
      }
      if (!state.pending.length && state.batchProgress !== undefined) {
        state.stagnant = state.batchProgress ? 0 : state.stagnant + 1;
        delete state.batchProgress;
      }
      if (now >= state.deadline) {
        // Retire permits immediately. Keep their ids only for pairing
        // receipts of effects dispatched before expiry, never for issuance.
        if (state.pending.length) return { ...state, draining: state.draining || state.permitted, permitted: [] };
        delete state.draining;
        return stop('DEADLINE_EXCEEDED');
      }
      // Let the Host drain the whole issued batch before closing the turn.
      if (!state.pending.length && state.errors >= state.limits.errors) return stop('REPEATED_TOOL_FAILURE');
      if (!state.pending.length && state.stagnant >= state.limits.stagnant) return stop('NO_PROGRESS');
      if (!state.pending.length) warnBeforeLimit(state,state.errors,state.stagnant);
      return state;
    }
    case 'device-observation': {
      if (state.pending.length || state.awaitingModel) fail('PENDING_EFFECT', 'A device observation must follow its paired result.');
      if (typeof event.ok !== 'boolean' || !identity(event.progressKey) || !identity(event.action)) fail('INVALID_RESULT', 'Invalid device observation.');
      const prior = state.deviceProgress || { seen: [], unchanged: 0, unresolvedErrors: 0 };
      const resolves = ['tap', 'type_text', 'submit_input', 'swipe', 'scroll', 'back', 'home', 'recents', 'notifications', 'open_app', 'open_link', 'intent', 'handoff'].includes(event.action);
      const unresolvedErrors = !event.ok ? prior.unresolvedErrors + 1 : resolves ? 0 : prior.unresolvedErrors;
      const repeated = prior.seen.includes(event.progressKey);
      state.deviceProgress = { seen: repeated ? prior.seen : [...prior.seen, event.progressKey], unchanged: repeated ? prior.unchanged + 1 : 0, unresolvedErrors };
      if (unresolvedErrors >= state.limits.errors) return stop('REPEATED_DEVICE_FAILURE');
      if (state.deviceProgress.unchanged >= state.limits.stagnant) return stop('NO_PROGRESS');
      warnBeforeLimit(state,unresolvedErrors,state.deviceProgress.unchanged);
      return state;
    }
    case 'complete':
      // On a phone a member hands its finished answer over between two requests of the lead (`member`).
      if (!state.awaitingModel && !(event.member === true && state.internalRouting) || state.pending.length) fail('PENDING_EFFECT', 'A final answer cannot drop pending tools.');
      if (state.requestMode === 'report') return stop('ROUND_LIMIT');
      return { ...state, status: 'completed', awaitingModel: false };
    default: fail('UNKNOWN_EVENT', 'Unknown turn event.');
  }
}

export function turnStopReply(reason, text = '', locale) {
  const language = locale || resolveReplyLocale({ text });
  if (reason === 'ROUND_LIMIT' && ['zh','en'].includes(language)) return AGENT_LOOP_CONTRACT.loop.toolLimitReply[language];
  return runtimeMessage('stop', language, { reason: stopReasonText(reason || 'LOOP_STOPPED', language) });
}
