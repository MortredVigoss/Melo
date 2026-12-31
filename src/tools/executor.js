import { planBatch, publicationFor } from './batchPlan.js';
import { measureStage } from '../runtime/performanceTrace.js';
import { openLiveCommand } from './liveCommand.js';
import { reserveTurnEffect } from '../runtime/turnEffects.js';
import { traceToolCall, prepareToolDispatch, traceToolDispatch } from '../runtime/loopTrace.js';
import { pendingTurnReading, turnNeedsMessage, watchToolAuthority } from '../runtime/turnAccess.js';
import { producesMedia, requestAllowsTool, usesNetwork } from '../../shared/agent/retrieval/requestPolicy.js';
import {workspaceForTool,ownedWorkspaceSafety} from '../services/workspace/toolWorkspace.js';
import { toolEffect } from '../../shared/agent/toolEffects.js';
import {trackWorkspaceWork} from '../agents/workspaceScheduling.js';
import {narrowCapabilityScope,scopeAllowsTool,missingCapabilityScope,liveCapabilityScope} from '../domain/agent/capabilityScope.js';
import {resolveCapabilityContext} from '../services/agent/capabilityContext.js';
import {requestCapabilityElevation} from '../services/agent/capabilityElevation.js';
import { recordTaskApproval } from '../services/task/taskApprovalCheckpoint.js';
import { operationScope } from '../safety/permissionContext.js';
import { reserveTaskOperation } from '../services/task/operationLedger.js';
import { randomUUID } from 'node:crypto';
import { observeTool } from './executionObservation.js';
import { toolConcurrencySafe } from './tool.js';
import { currentRequestContext, runWithRequestContext } from '../runtime/requestScope.js';
/**
 * Tool executor.
 *
 * Handles:
 *   - Pre-execution permission checks (via permissions.js)
 *   - Concurrent vs serial execution based on toolConcurrencySafe(tool, args)
 *     (per-call `concurrency` declaration, falling back to tool.isConcurrencySafe)
 *   - Timeout enforcement per-call
 *   - Structured ToolResult output
 *
 * Usage:
 *   const result = await executeTool(tool, args, { sseEmitter, workspacePath, signal, chatId, onOutput });
 */

import { requestPermission, checkPermissionRule, confirmTurn } from './permissions.js';
import { emitHook } from '../plugins/hooks.js';
import { finalizeToolResult } from './toolResult.js';
import { resolveRuntimePaths } from '../runtime/paths.js';
import { budgetExhausted, recordUsage, workRemainingMs } from '../runtime/runBudget.js';
import { setRunTimeout } from '../runtime/userWait.js';
import { AGENT_LOOP_CONTRACT, fillTemplate } from '../runtime/agentLoopContract.js';

const DEFAULT_TOOL_TIMEOUT_MS = AGENT_LOOP_CONTRACT.executionLimits.toolTimeoutMs;

// How long one call of a tool may run. A tool whose own time limits are settings (web search and page
// reads: the user may raise them to 120 s) names the time those settings need through `timeoutFor`;
// it can only ask for more than the general limit, never less. The general 60 s used to end such a
// call first, so raising the search timeout produced a tool timeout instead of a longer search.
export function toolTimeoutCeiling(tool, config) {
  if (typeof tool?.timeoutFor === 'function') return Math.max(DEFAULT_TOOL_TIMEOUT_MS, Math.floor(Number(tool.timeoutFor(config || {})) || 0));
  return tool?.timeout ?? DEFAULT_TOOL_TIMEOUT_MS;
}

/**
 * Execute a single tool with full permission + error handling.
 *
 * @param {Object}   tool            - validated Tool object
 * @param {Object}   args            - arguments from the model
 * @param {Object}   options
 * @param {Function} [options.sseEmitter]   - (event, payload) => void
 * @param {string}   [options.workspacePath]
 * @param {AbortSignal} [options.signal]
 * @param {string}   [options.chatId]
 * @param {Function} [options.onOutput]     - streaming output (chunk: string) => void
 * @param {Function} [options.onExecutionStarted] - (providerCallId) => void, before a call that may change something takes effect
 * @returns {Promise<import('./tool.js').ToolResult>}
 */
export async function executeTool(tool, args, options = {}) {
  return traceToolCall(tool, args, options, () => executeToolWithTraceContext(tool, args, options));
}
async function executeToolWithTraceContext(tool, args, options = {}) {
  // Ambient authority cannot be replaced by an options bag. Options may only
  // narrow it; the scoped implementation is private so callers cannot skip it.
  const ambient=currentRequestContext();
  const resolved=await resolveCapabilityContext(ambient || options.requestContext);
  if (!resolved) return missingCapabilityScope();
  if (!requestAllowsTool(tool, resolved.requestToolPolicy, args)) return finalizeToolResult(requestDenial());
  // A run without the user (safety/unattended.js) decides here what can only wait for them.
  const waits = resolved.unattended?.refuse(tool, args);
  if (waits) return finalizeToolResult(waits);
  // Grants are never baked into a scope: every call is checked against the
  // grant-free view, and live grants (or a user prompt) are consulted only when
  // that view denies — so a revocation applies to the very next call.
  let capabilityScope=liveCapabilityScope(narrowCapabilityScope(resolved.capabilityScope,{capabilities:options.capabilities,allowedToolIds:options.allowedToolIds}));
  let capabilityElevation=null;
  let validGrant=()=>scopeAllowsTool(capabilityScope,tool,args);
  if (!scopeAllowsTool(capabilityScope,tool,args)) {
    // Capability elevation (2026-10-20): beyond-parent / just-in-time prompts on
    // an interactive surface; otherwise the same CAPABILITY_DENIED as before.
    let outcome;
    try { outcome=await requestCapabilityElevation({scope:capabilityScope,tool,args,context:resolved,sseEmitter:options.sseEmitter,signal:options.signal}); }
    catch { outcome={allowed:false}; }
    if (!outcome.allowed) return finalizeToolResult(outcome.result || {ok:false,error:'CAPABILITY_DENIED',output:`Agent ${capabilityScope.agentId} is not allowed to execute ${tool.id}.`,meta:{denied:true,executionStarted:false}});
    if (!requestAllowsTool(tool, resolved.requestToolPolicy, args)) return finalizeToolResult(requestDenial());
    capabilityScope=outcome.scope;
    validGrant=outcome.current;
    capabilityElevation=outcome.meta;
  }
  let workspacePath;
  try {workspacePath=await workspaceForTool(resolved,tool,args,options.workspacePath);}
  catch(error) {return finalizeToolResult({ok:false,error:error.code || 'WORKSPACE_UNAVAILABLE',output:error.message,meta:{denied:true,executionStarted:false}});}
  const ownedWorkspace=await ownedWorkspaceSafety(resolved,workspacePath);
  const permissionScope=await operationScope(resolved,workspacePath,capabilityScope.agentId);
  const capabilityCurrent=()=>!options.signal?.aborted && validGrant() &&
    (!resolved.capabilityCurrent || resolved.capabilityCurrent());
  const requestContext=Object.freeze({...resolved,config:options.config || resolved.config,
    workspacePath,ownedWorkspace,capabilityScope,permissionScope,capabilityCurrent});
  const scopedOptions={...options,workspacePath,requestContext,capabilities:capabilityScope.capabilities,agentId:capabilityScope.agentId,
    allowedToolIds:capabilityScope.allowedToolIds,taskId:resolved.turnBinding?.taskId || null};
  const result=await runWithRequestContext(requestContext,()=>executeScopedTool(tool,args,scopedOptions));
  // Audit (rule 7): the decision travels with the result into the tool record.
  return capabilityElevation && result && typeof result==='object' ? {...result,meta:{...result.meta,capabilityElevation}} : result;
}

function requestDenial() {
  return {
    ok: false, error: 'REQUEST_TOOL_DENIED', output: 'The user prohibited this tool or network operation for the current turn.',
    meta: { denied: true, executionStarted: false },
  };
}

async function executeScopedTool(tool,args,options) {
  const requestContext=options.requestContext;
  const id = options.toolCallId || randomUUID();
  let executionStarted = false;
  const dispatched = () => {
    if (executionStarted) return;
    executionStarted = true;
    // Write ahead of the effect, after waiting for permissions and updated instructions.
    if (['write','unknown'].includes(toolEffect(tool.id,args,tool))) options.onExecutionStarted?.(options.providerCallId);
  };
  const observe = (status, result) => {
    if (status==='running' && tool.observesOwnLifecycle) dispatched();
    try { options.sseEmitter?.('execution_event', observeTool({ id, name: tool.id, args, status, result, tool })); } catch {}
  };
  let waiting = false;
  const emit = (type,payload) => {
    if(type === 'tool_permission' && options.taskId) {
      waiting = true;
      recordTaskApproval(requestContext,options.taskId,id,payload.operation || tool.id,true).catch(()=>{});
    }
    // An event raised inside a member (its prompts bubble up through the parent's
    // delegate call) keeps the member's Agent id; the executing Agent fills it otherwise.
    options.sseEmitter?.(type,{...payload,agentId:payload?.agentId || options.agentId || requestContext?.turnBinding?.role});
  };
  observe('queued');
  try {
    // Provider call ids are local to one loop. Parallel agents with the
    // same role need separate namespaces even when the model reuses an id.
    const runId = requestContext?.runId || 'direct';
    const invocationId = options.operationScopeId ? JSON.stringify([runId,options.operationScopeId,id]) : `${runId}:${id}`;
    const ticket = reserveTaskOperation({
      locale:options.config?.replyLanguage, home:requestContext?.home || options.meloHome || resolveRuntimePaths().home,
      taskId:options.taskId,tool,args,workspacePath:options.workspacePath,invocationId,
      receiptScope:[requestContext?.chatId,requestContext?.turnBinding?.role,requestContext?.permissionScope,options.operationScopeId],
    });
    if (ticket?.result) {
      // Replay never reserves a second effect or overwrites the first one.
      observe(null,ticket.result);
      return ticket.result;
    }
    let effect, result;
    const finish = receipt => {
      // A same-turn replay did not dispatch another task operation. Release
      // its unused reservation without rebinding the original receipt.
      try {
        if (effect?.result) {
          ticket?.finish({ok:false,meta:{executionStarted:false}});
          return;
        }
        return ticket?.finish(receipt);
      }
      finally { effect?.finish?.(receipt); }
    };
    try {
      effect = reserveTurnEffect(requestContext?.turnEffects, tool, args, options.workspacePath, requestContext?.budget || null,
        invocationId,options.config?.replyLanguage,requestContext);
      result = effect?.result || await runObservedTool(tool, args, { ...options, sseEmitter:emit, observe, dispatched, track:ticket?.track });
    } catch(error) {
      finish({ok:false,meta:{executionStarted}});
      throw error;
    }
    // Refusal before dispatch is final for this wait. A timeout after
    // dispatch leaves a guard even when the current caller has returned.
    if (!executionStarted && result.meta?.aborted) result = { ...result, meta: { ...result.meta, executionStarted: false } };
    const receipt = { ...result, meta: { executionStarted: executionStarted || result.ok === true, ...result.meta } };
    const meta=finish(receipt);
    if (meta) result={...result,meta};
    observe(null, result);
    return result;
  } catch (error) {
    observe(null, { ok: false, output: error.message, error: error.code, meta: { aborted: !!options.signal?.aborted } });
    throw error;
  } finally { if(waiting) await recordTaskApproval(requestContext,options.taskId,id,tool.id,false).catch(()=>{}); }
}

async function runObservedTool(tool, args, options = {}) {
  const requestContext = options.requestContext || currentRequestContext();
  const meloHome = options.meloHome || requestContext?.home || resolveRuntimePaths().home;
  const { sseEmitter, workspacePath, signal, chatId, onOutput, config, agentDepth, allowedToolIds } = options;

  // ── Permission gate ──────────────────────────────────────────────────────────
  // A call that already asks the user shows what it is about to do, so one answer is enough for it.
  const policy = requestContext.requestToolPolicy;
  try {
    for (let pending; (pending = pendingTurnReading(policy, signal));) await pending;
  } catch (error) {
    if (!signal?.aborted) throw error;
    return finalizeToolResult({ ok: false, output: 'Aborted before execution.', error: 'ABORTED', meta: { aborted: true } });
  }
  if (turnNeedsMessage(policy) || !requestAllowsTool(tool, policy, args)) return finalizeToolResult(requestDenial());
  const topics = [...(policy?.networkUnconfirmed && usesNetwork(tool, args) ? ['network'] : []), ...(policy?.mediaUnconfirmed && producesMedia(tool, args) ? ['media'] : [])];
  const askFirst = topics.length > 0 &&
    (tool.requiresPermission === false || tool.permissionGate === 'file-safety' || await checkPermissionRule(tool.id, args, chatId) !== 'ask');
  if (tool.requiresPermission !== false || askFirst) {
    options.observe?.('waiting');
    try {
      // Pass chatId so session-scope grants don't leak across chats.
      if (askFirst) {
        if (await checkPermissionRule(tool.id, args, chatId) === 'deny') throw new Error(`Tool "${tool.id}" is not permitted by policy.`);
        await confirmTurn({ topics, toolId: tool.id, sseEmitter, signal, chatId, context: requestContext });
      } else if (tool.permissionGate === 'file-safety' || requestContext.unattended) {
        // The file gate owns the concrete path/diff consent. Keep explicit
        // user deny policies, but never ask twice for the same operation.
        // Without the user nobody can be asked; what may run was decided above.
        if (await checkPermissionRule(tool.id, args, chatId) === 'deny') throw new Error(`Tool "${tool.id}" is not permitted by policy.`);
      } else await requestPermission(tool.id, args, sseEmitter, signal, chatId, requestContext);
    } catch (err) {
      // Stopped while the card was open: the user decided nothing.
      if (signal?.aborted) return finalizeToolResult({ ok: false, output: 'Aborted before execution.', error: 'ABORTED', meta: { aborted: true } });
      // Only this run could not tell whether its words forbid going online; the user has nothing to decide for the next one.
      const doubt = askFirst && topics.every(topic => topic === 'network');
      if (err.code === 'PERMISSION_NO_SURFACE' && !doubt) requestContext.unattended?.wait(tool.id, '');
      return finalizeToolResult({
        ok: false,
        output: err.message,
        error: err.code === 'PERMISSION_NO_SURFACE' ? 'PERMISSION_NO_SURFACE' : 'PERMISSION_DENIED',
        meta: { denied: true, detail: err.message },
      });
    }
  }

  if (!requestAllowsTool(tool, requestContext.requestToolPolicy, args)) return finalizeToolResult(requestDenial());

  // ── Abort guard ──────────────────────────────────────────────────────────────
  if (signal?.aborted) {
    return finalizeToolResult({
      ok: false,
      output: 'Aborted before execution.',
      error: 'ABORTED',
      meta: { aborted: true },
    });
  }

  // ── Run budget gate (design audit C1) ────────────────────────────────────────
  // The turn's deadline / token / tool-call pool lives on the request context.
  // A call past the limit is answered locally so the model gets an explicit
  // code instead of another timeout; every call that does run is counted.
  const budget = requestContext?.budget || null;
  const exhausted = budgetExhausted(budget);
  if (exhausted) {
    return finalizeToolResult({
      ok: false,
      output: fillTemplate(AGENT_LOOP_CONTRACT.budget.toolSkippedTemplate, { reason: exhausted.reason, tool: tool.id }),
      error: 'BUDGET_EXHAUSTED',
      meta: { executionStarted: false, budget: { reason: exhausted.reason, limit: exhausted.limit, used: exhausted.used } },
    });
  }
  recordUsage(budget, { toolCalls: 1 });

  // ── Plugin hook: tool:before ────────────────────────────────────────────────
  // Bounded (agent-loop-audit #2): a stuck plugin cannot block the tool or the
  // chat queue; the caller's abort also cancels the wait.
  await emitHook('tool:before', { toolId: tool.id, args, runId: requestContext?.runId, requestId: requestContext?.requestId }, { signal });

  const controller = new AbortController();
  // A permission can be raised inside a tool after dispatch. The owner
  // cancels its pending approval from the abort listener, so its matching
  // close must outlive the controller. Do not forward arbitrary late events.
  const prompts = new Map();
  let cardOpenAtStop = false;
  function emitDuringExecution(type, payload, ...rest) {
    const id = payload?.requestId;
    const closesPrompt = id && prompts.get(id) === type;
    if (controller.signal.aborted && !closesPrompt) return;
    if (closesPrompt) prompts.delete(id);
    if (closesPrompt && controller.signal.aborted) cardOpenAtStop = true;
    if (id && (type === 'tool_permission' || type === 'capability_request')) {
      prompts.set(id, type + '_closed');
      if (tool.observesOwnLifecycle) options.observe?.('waiting');
    }
    sseEmitter(type, payload, ...rest);
  }
  let cancelError = null;
  let rejectCancelled;
  const cancelled = new Promise((_, reject) => { rejectCancelled = reject; });
  const cancel = error => {
    if (controller.signal.aborted) return;
    cancelError = error;
    rejectCancelled(error);
    controller.abort(error);
  };
  const onAbort = () => cancel(Object.assign(new Error('Tool execution aborted.'), { code: 'ABORTED' }));
  let unwatch;
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();

  let liveCommand;
  const executionState = status => {
    if (controller.signal.aborted) return;
    if (status === 'waiting' || status === 'running') { toolWaits = status === 'waiting'; setClock(); }
    if (status === 'running' && tool.id === 'bash' && options.liveCommandEvents && !liveCommand) {
      liveCommand = openLiveCommand({
        chatId, callId: options.providerCallId, emit: sseEmitter,
        // bash owns this child group. Wait for its close receipt before the turn continues.
        stop: () => controller.abort(Object.assign(new Error('Command stopped by user.'), { code: 'STOPPED_BY_USER' })),
      });
    }
    if (status === 'waiting' || status === 'running') options.observe?.(status);
  };

  // ── Execution context ────────────────────────────────────────────────────────
  // Every card asked for in this scope stops the clock below (userWait.js).
  const toolContext = Object.freeze({ ...requestContext, holdToolClock });
  const context = {
    requestContext: toolContext,
    priorPublication: options.priorPublication,
    runId: requestContext?.runId,
    requestId: requestContext?.requestId,
    meloHome,
    signal: controller.signal,
    workspacePath,
    onOutput: typeof onOutput === 'function' || (tool.id === 'bash' && options.liveCommandEvents) ? (text, channel) => {
      if (controller.signal.aborted) return;
      if (liveCommand) liveCommand.append(text, channel);
      else onOutput?.(text);
    } : onOutput,
    chatId,
    config,
    onExecutionState: executionState,
    sseEmitter: typeof sseEmitter === 'function' ? emitDuringExecution : sseEmitter,
    agentDepth: agentDepth || 0,
    agentId: options.agentId,
    capabilities: options.capabilities,
    capabilityScope: requestContext.capabilityScope,
    collaboration: options.collaboration,
    agentProfiles: options.agentProfiles,
    extraTools: options.extraTools,
    projectId: options.projectId,
    ancestry: options.ancestry,
    maxDelegationDepth: options.maxDelegationDepth,
    memberBackground: options.memberBackground,
    pictures: options.pictures,
    chatSource: options.chatSource,
    // Null is the legacy unrestricted caller; an array (including []) means the sub-agent
    // must stay within this whitelist. Tools like `agent` propagate this downward.
    allowedToolIds: Array.isArray(allowedToolIds) ? allowedToolIds : null,
  };

  // ── Run with timeout wrapper ─────────────────────────────────────────────────
  // The tool's own ceiling, cut to whatever run time is left (C1). While a card of this tool, or of
  // a member inside it, is open, only the run's deadline keeps counting. The clock goes on from
  // where it stood when the last card closes, however it closes.
  const timeout = Math.max(1, Math.min(toolTimeoutCeiling(tool, config || requestContext?.config), workRemainingMs(budget)));
  const elapsedClock = typeof budget?.now === 'function' ? budget.now : Date.now;
  let endTimeout = () => {}, clockLeft = timeout, clockStarted = null, toolWaits = false, openCards = 0, over = false;
  const arm = ms => { endTimeout(); endTimeout = setRunTimeout(budget, expire, Math.max(1, Math.min(ms, workRemainingMs(budget), 2 ** 31 - 1))); };
  function startClock() {
    if (clockStarted !== null) return;
    clockStarted = elapsedClock();
    arm(clockLeft);
  }
  function pauseClock() {
    if (clockStarted === null) return;
    clockLeft = Math.max(1, clockLeft - (elapsedClock() - clockStarted));
    clockStarted = null;
    arm(Infinity);
  }
  function setClock() {
    // A card can close after the tool has ended; no timer may start then.
    if (over || controller.signal.aborted) return;
    if (toolWaits || openCards) pauseClock(); else startClock();
  }
  function endClock() { over = true; endTimeout(); }
  /** One open card. Returns the function that reports it closed; calling it again does nothing. */
  function holdToolClock() {
    const resumeOuter = requestContext.holdToolClock?.();
    let open = true;
    openCards++;
    setClock();
    return () => {
      if (!open) return;
      open = false;
      openCards--;
      setClock();
      resumeOuter?.();
    };
  }
  function expire() {
    // Bug audit T7: a cut caused by the run deadline is reported as
    // BUDGET_EXHAUSTED, so the model stops instead of retrying "the tool".
    const byBudget = budget && workRemainingMs(budget) <= 0;
    cancel(Object.assign(
      new Error(byBudget
        ? `Run budget (deadline) ran out while tool "${tool.id}" was running (${timeout / 1000}s in); the run budget, not the tool's own time limit, was exhausted.`
        : `Tool "${tool.id}" timed out after ${timeout / 1000}s.`),
      { code: byBudget ? 'BUDGET_EXHAUSTED' : 'TOOL_TIMEOUT' },
    ));
  }
  startClock();

  try {
    const work = trackWorkspaceWork(Promise.resolve().then(async () => {
      if (controller.signal.aborted) throw cancelError;
      // A progress event can deliver a new instruction. Drain it before
      // marking this operation dispatched or running the tool.
      if (!tool.observesOwnLifecycle) options.observe?.('running');
      await prepareToolDispatch(tool.id);
      for (let pending; (pending = pendingTurnReading(policy, controller.signal));) await pending;
      if (turnNeedsMessage(policy) || (policy?.networkUnconfirmed && !topics.includes('network') && usesNetwork(tool, args))) return requestDenial();
      if (controller.signal.aborted) throw cancelError;
      // Approvals, workspace resolution and tracing can all yield.
      if (!requestAllowsTool(tool, requestContext.requestToolPolicy, args)) return requestDenial();
      if (!requestContext.capabilityCurrent()) return requestDenial();
      // Before dispatch a denial is known to have done nothing. After
      // dispatch revoke the signal used for internal approvals and I/O;
      // the operation may have started, so keep its uncertain receipt.
      unwatch = watchToolAuthority(requestContext.requestToolPolicy,tool,args,() =>
        cancel(Object.assign(new Error('Tool authorization revoked.'), {code:'REQUEST_TOOL_DENIED'})));
      if (controller.signal.aborted) throw cancelError;
      return measureStage('tool.run', () => {
        if (!requestContext.capabilityCurrent()) return requestDenial();
        if (!tool.observesOwnLifecycle) options.dispatched();
        if (controller.signal.aborted) throw cancelError;
        traceToolDispatch(tool.id);
        return runWithRequestContext(toolContext, () => tool.run(args, context));
      });
    }));
    options.track?.(work);
    const rawResult = await Promise.race([work,cancelled]);
    unwatch?.();
    if (cancelError) throw cancelError;
    endClock();
    // Normalise — ensure ok/output fields exist.  G-1d (2026-05-11):
    // preserve `evidenceTrail` (3 search tools' fallback diagnostic structure
    // from Phase G-1a/b/c) through normalization.  Without this preservation
    // step, every tool result reaching `chatExecutionRunner` / `subAgent` /
    // `skillExecutor` silently lost the trail — the data was produced but
    // never reachable by downstream consumers.  This is the smallest slice
    // of G-1d (chat thread state 写 trail): once the executor preserves
    // the field, callers CAN store/surface it; previously they couldn't.
    let result;
    if (!rawResult || typeof rawResult !== 'object') {
      result = { ok: true, output: String(rawResult ?? ''), meta: {} };
    } else {
      result = {
        ok: rawResult.ok !== false,
        output: typeof rawResult.output === 'string' ? rawResult.output : JSON.stringify(rawResult),
        error: rawResult.error,
        meta: rawResult.meta ?? {},
      };
      // Ephemeral page bodies for completion evidence; trace/persistence use
      // their existing allowlists and deliberately never store this field.
      if ((tool.id === 'web_search' || tool.id.startsWith('mcp:')) && Array.isArray(rawResult.completionSources)) result.completionSources = rawResult.completionSources;
      // Bug audit T1 (2026-10-18): the B1 envelope fields a tool sets itself
      // (`status:'empty'`, `code:'NO_RESULTS'`) must survive normalisation,
      // otherwise finalizeToolResult sees a plain `ok:true` and the model
      // never gets the NO_RESULTS hint for grep/glob/search_history/read_history.
      if (typeof rawResult.status === 'string') result.status = rawResult.status;
      if (typeof rawResult.code === 'string') result.code = rawResult.code;
      // Only attach evidenceTrail when the tool actually produced one;
      // avoids polluting all other tools' results with `evidenceTrail: undefined`.
      if (Array.isArray(rawResult.evidenceTrail) && rawResult.evidenceTrail.length > 0) {
        result.evidenceTrail = rawResult.evidenceTrail;
      }
    }
    // Envelope (design audit B1): status ok|empty|error + canonical code.
    result = finalizeToolResult(result);
    // Plugin hook: tool:after (bounded; a cancelled tool does not wait for it)
    await emitHook('tool:after', { toolId: tool.id, args, result }, { signal });
    return result;
  } catch (err) {
    endClock();
    const byBudget = cancelError?.code === 'BUDGET_EXHAUSTED';
    const result = finalizeToolResult({
      ok: false,
      output: `Tool error: ${err.message}`,
      error: err.code && /^[A-Z][A-Z0-9_]{1,63}$/.test(String(err.code)) ? err.code : err.message,
      ...(byBudget ? { code: 'BUDGET_EXHAUSTED' } : {}),
      meta: cancelError
        ? { aborted: true, timedOut: cancelError.code === 'TOOL_TIMEOUT' || byBudget,
          ...(cardOpenAtStop && toolEffect(tool.id, args, tool) === 'read' ? { executionStarted: false } : {}),
          ...(byBudget ? { budget: { reason: 'deadline', limit: budget.deadlineAt - budget.startedAt, used: (typeof budget.now === 'function' ? budget.now() : Date.now()) - budget.startedAt } } : {}) }
        : {},
    });
    if (!cancelError) await emitHook('tool:after', { toolId: tool.id, args, result }, { signal });
    return result;
  } finally {
    endClock();
    unwatch?.();
    liveCommand?.close();
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Execute multiple tool calls, respecting concurrency constraints.
 *
 * - Calls judged concurrency-safe (toolConcurrencySafe(tool, args): the tool's
 *   `concurrency` declaration evaluated for these args, else isConcurrencySafe)
 *   run in parallel (grouped together).
 * - Serial calls flush any pending parallel group first, then run alone.
 *
 * Returns an array of { toolCallId, toolId, result } in original order.
 *
 * @param {Array<{ id: string, tool: Object|null, args: Object, callRef?: Object }>} proposals
 *   A null tool denotes a rejection already paired by the caller. It can
 *   block dependent reads, but never executes or creates a second receipt.
 * @param {Object} options  - same as executeTool options
 * @returns {Promise<Array<{ id: string, toolId: string, result: import('./tool.js').ToolResult }>>}
 */
export async function executeToolCalls(proposals, options = {}) {
  if (!proposals.length) return [];
  const calls = planBatch(proposals, options.workspacePath);
  if (calls.length > 32 || new Set(calls.map(call => call.id)).size !== calls.length) {
    return calls.map(call => ({ id: call.id, toolId: call.tool?.id,
      result: { ok: false, error: 'INVALID_TOOL_BATCH', output: 'Too many calls or duplicate call IDs; no tools in this batch were executed.' } }));
  }

  const results = new Array(calls.length);
  let parallelGroup = []; // indices of queued concurrent-safe calls
  // Design audit D1: every entry also reports wall-clock timing and the
  // scheduling group it ran in (one number per parallel flush or serial call)
  // so the runner can build the ToolInvocationRecord without re-timing.
  let groupSequence = 0;

  async function executeIndex(idx, group) {
    const { id, tool, args, after } = calls[idx];
    const startedAt = Date.now();
    let result;
    try {
      const priorPublication = publicationFor(after, results);
      if (after && !priorPublication) {
        result = finalizeToolResult({ ok:false, error:'PREREQUISITE_NOT_MET',
          output:'Dependent read not started. The previous publication is not verified.',
          meta:{executionStarted:false} });
      } else {
        result = await executeTool(tool, args, { ...options, priorPublication, providerCallId:id, toolCallId:`${options.executionPrefix || ''}${id}` });
      }
    } catch (error) {
      // A scope/ledger failure is also a result for this call. Await the rest
      // of the batch before any serial write or next model request begins.
      result = finalizeToolResult({ ok: false, error: error.code || 'TOOL_EXECUTION_FAILED', output: error.message,
        meta: { aborted: !!options.signal?.aborted } });
    }
    results[idx] = { id, toolId: tool.id, result, startedAt, finishedAt: Date.now(), parallelGroup: group };
  }

  async function flushParallel() {
    if (!parallelGroup.length) return;
    const group = parallelGroup.slice();
    parallelGroup = [];
    const groupId = groupSequence++;
    let cursor = 0;
    await Promise.all(
      Array.from({ length: Math.min(4, group.length) }, async () => {
        while (cursor < group.length) {
          const idx = group[cursor++];
          await executeIndex(idx, groupId);
        }
      }),
    );
  }

  for (let i = 0; i < calls.length; i++) {
    const { tool, args } = calls[i];

    if (toolConcurrencySafe(tool, args)) {
      parallelGroup.push(i);
    } else {
      // Flush any accumulated safe tools first
      await flushParallel();
      // Then run this serial tool
      await executeIndex(i, groupSequence++);
    }
  }

  // Flush remaining parallel group
  await flushParallel();

  return results;
}
