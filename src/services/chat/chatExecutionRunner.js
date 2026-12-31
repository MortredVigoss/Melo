import { supplementPolicy } from './supplements.js';
import { createTurnMaterials } from '../../runtime/turnMaterials.js';
import { createTurnEffects } from '../../runtime/turnEffects.js';
import { runDeadline } from '../../runtime/runDeadline.js';
import { endTaskPermissions } from '../../safety/fileSafetyGate.js';
import { endTaskToolPermissions } from '../../tools/permissions.js';
import { withLoopTrace, currentLoopTrace, traceModelCall, traceEvent } from '../../runtime/loopTrace.js';
import { uniqueModelReceipts } from '../../runtime/usage.js';
import { captureBehavior } from '../../runtime/runtimeBehavior.js';
import { initialTurnPolicy } from '../../../shared/agent/turnAccess.js';
import {resolveCapabilityContext} from '../agent/capabilityContext.js';
import {missingCapabilityScope} from '../../domain/agent/capabilityScope.js';
import { measureStage, startStage } from '../../runtime/performanceTrace.js';
import { observeModelReplies } from './executionPipeline.js';
import { createRequestContext } from '../../runtime/requestContext.js';
import { currentRequestContext, runWithRequestContext } from '../../runtime/requestScope.js';
import { budgetedReply } from '../../runtime/budgetedReply.js';
import { reserveDelivery, admitModel, armBudget, modelOutputLimit, recordReceipt, requestTimeoutMs } from '../../runtime/runBudget.js';
import { withModelRetry } from '../../runtime/modelRetry.js';
import { AGENT_LOOP_CONTRACT } from '../../runtime/agentLoopContract.js';
import { estimateMessagesTokens, estimateTextTokens } from '../../memory/tokenEstimate.js';
// Chat agent execution graph runner — sub-phase 7d-5δ commit 7b of the
// desktopStore decomposition. byte-for-byte port (CLAUDE.md §5).
//
// Owns the chat-side variant of the agent execution graph: a three-node
// pipeline (prepare → invoke-model → finalize) that drives Melo's main
// conversational loop. Used by the desktop chat panel, sendChatMessage,
// the Telegram / Discord bridges, and the approval-execution path.
//
// All upstream dependencies live in dedicated leaf modules (every other
// 7d-5* commit was prep work for exactly this — the runner imports zero
// symbols from desktopStore.js). Since architecture B2 (2026-10-20) each
// node lives in ./execution/<name>Node.js as a factory over the turn object
// built below; the skill-index singleton moved with its only user,
// prepareNode.js.

import {
  createStateGraph,
  runStateGraph,
} from '../../agentGraph.js';
import { getEmbedding } from '../../memory/embeddings.js';
import { createOpenAICompatibleReply } from '../../openai.js';
import { resolveContextBudget } from './contextBudget.js';
import { roomForChoices } from '../../../shared/agent/askUser.js';
import { createFinalizeNode } from './execution/finalizeNode.js';
import { createInvokeModelNode } from './execution/invokeModelNode.js';
import { createPrepareNode } from './execution/prepareNode.js';

// The most one reply may ask for in a turn that counts every token: a model refuses a
// request for more than it can write, whatever the turn has left.
const METERED_REPLY_TOKENS = 16_384;

export async function runChatAgentExecutionGraph({
  context,
  home,
  config,
  state,
  chat,
  workspace,
  connectors,
  skills,
  latestUserMessage,
  imageTask = null,
  teamPlan = null,
  onImageTaskResolved,
  onImageProgress,
  agentId,
  background = false,
  channelContext = null,
  signal,
  onDelta,
  onUrgentNotice,
  onReasoningDelta,
  sseEmitter,
  providerProfile = 'default',
  voiceTurn = false,
  pendingAnswer = null,
  workGrants = null,
  _dependencies = {},
}) {
  context ||= createRequestContext({ home, chatId: chat.id, signal, config, workspacePath: workspace?.rootPath });
  if (!context.capabilityScope) {
    context=await resolveCapabilityContext(context,{state,chat,agentId});
    if (!context) throw Object.assign(new Error(missingCapabilityScope().output),{code:'CAPABILITY_SCOPE_MISSING'});
  }
  if (!context.requestToolPolicy) {
    const policy = initialTurnPolicy(context.interpretation);
    context = Object.freeze({ ...context, requestToolPolicy: Object.freeze(supplementPolicy(chat.id, policy, context)) });
  }
  if (!context.turnMaterials) context = Object.freeze({ ...context, turnMaterials: createTurnMaterials(context.requestToolPolicy) });
  if (!context.turnEffects) context = Object.freeze({ ...context, turnEffects: createTurnEffects() });
  if (currentRequestContext() !== context) return runWithRequestContext(context, () => runChatAgentExecutionGraph({ ...arguments[0], context }));
  home ||= context.home;
  if (currentLoopTrace()?.context.logicalRunId !== String(context.requestId)) return withLoopTrace({ home, runId: String(context.requestId), goal: latestUserMessage,
    metadata: { chatId: chat.id, agentId: agentId || null, projectId: chat.projectId || null }, limits: _dependencies.traceLimits }, () => runChatAgentExecutionGraph({ ...arguments[0], context, home }));
  const env = captureBehavior(config, context.env);
  const firstToken = startStage('turn.prepare_to_first_token');
  const originalDelta = onDelta;
  if (typeof originalDelta === 'function') onDelta = (...args) => {
    if (args[0]?.delta || args[0]?.text) firstToken();
    return originalDelta(...args);
  };
  // The reading of this message was made before the graph and belongs to the same turn.
  const modelResponses = [...uniqueModelReceipts(context.interpretation?.receipts || [])];
  const replyProvider = _dependencies.createReply || createOpenAICompatibleReply;
  const observedProviderReply = observeModelReplies(replyProvider, sseEmitter);
  const observedReply = options => {
    context.turnMaterials.check(currentRequestContext()?.requestToolPolicy);
    return traceModelCall(options, observedProviderReply);
  };
  // Run budget (design audit C1): one deadline / input-token / tool-call pool
  // for the whole turn, shared by this loop, synchronous compaction (it uses
  // the same wrapper), the tool executor and member/skill sub-loops. The
  // context was created when the request arrived; the clock starts here.
  const budget = reserveDelivery(armBudget(context.budget || null));
  for (const receipt of modelResponses) recordReceipt(budget, receipt);
  const requestedTimeout = Number.isFinite(_dependencies.turnTimeoutMs) ? _dependencies.turnTimeoutMs : AGENT_LOOP_CONTRACT.loop.deepTask.deadlineMs;
  if (budget) {
    budget.hardDeadlineAt = budget.startedAt + Math.max(1, Math.ceil(requestedTimeout));
    budget.deadlineAt = Math.min(budget.deadlineAt, budget.hardDeadlineAt);
  }
  const deadline = runDeadline(budget, { ..._dependencies.deadlineClock, maxMs: Math.max(1, Math.ceil(requestedTimeout)) });
  const userSignal = signal || context.signal;
  signal = AbortSignal.any([userSignal, deadline.signal].filter(Boolean));
  // A refused delivery returns its slot. The next attempt needs a new
  // reservation just like a work request and gets the delivery deadline.
  const createReply = withModelRetry(async options => {
    options.signal?.throwIfAborted();
    const phase = options.budgetPhase || 'work';
    // Tool definitions travel as `functionTools` on native protocols; `tools` was never set there, so the
    // estimate left the largest fixed part of a request out (2026-11-10 audit).
    const estimatedInput = estimateMessagesTokens(options.messages || []) + Math.ceil(estimateTextTokens(options.systemPrompt || '') * 4 / 3) + estimateTextTokens(JSON.stringify(options.tools?.length ? options.tools : options.functionTools || []));
    const limit = budget?.maxTotalTokens == null ? null
      : modelOutputLimit(budget, { phase, inputTokens: estimatedInput, cap: options.maxTokens ?? METERED_REPLY_TOKENS });
    if (limit === 0) throw Object.assign(new Error('No remaining total token allowance.'), { code: 'BUDGET_EXHAUSTED' });
    const admission = admitModel(budget, { phase, inputTokens: estimatedInput, outputTokens: limit ?? 0 });
    if (!admission.allowed) throw Object.assign(new Error('The model request would spend the reserved delivery allowance.'), { code: 'BUDGET_EXHAUSTED', exhausted: admission.exhausted });
    const endFirstToken = typeof options.onDelta === 'function' ? startStage('model.first_token') : null;
    try {
      return await budgetedReply(budget, admission.claim, { estimate: estimatedInput, outputLimit: limit }, {
        ...options, ...(limit == null ? {} : { maxTokens: limit }),
        timeoutMs: budget ? requestTimeoutMs(budget, { phase, ...(options.timeoutMs ? { cap: options.timeoutMs } : {}) }) : options.timeoutMs,
        onDelta: endFirstToken ? (...args) => {
          if (args[0]?.delta || args[0]?.text) endFirstToken();
          return options.onDelta(...args);
        } : options.onDelta,
        onProviderResponse: value => {
          modelResponses.push({ ...value, ...(options.purpose ? { purpose: options.purpose } : {}) });
          options.onProviderResponse?.(value);
        },
      }, request => measureStage('model.request', () => observedReply(request)));
    } finally {
      traceEvent('budget.snapshot', {}, { used: budget?.used || null, limits: budget?.limits || null, deadlineAt: budget?.deadlineAt || null });
    }
  }, { remainingMs: options => requestTimeoutMs(budget, { phase: options.budgetPhase }) });
  const embedQuery = _dependencies.getEmbedding || getEmbedding;
  const contextBudget = resolveContextBudget(env, { config });
  // Per-turn prompt sections ride inside the current user message so the
  // system prompt and earlier history stay cache-stable across turns.
  // MELO_TURN_CONTEXT_IN_SYSTEM=1 restores the pre-2026-10-17 layout.
  const turnContextPlacement = env.MELO_TURN_CONTEXT_IN_SYSTEM === '1' ? 'system' : 'message';
  const promptDebug = env.MELO_PROMPT_DEBUG === '1';
  const modelOverrides = {
    apiKey: config.activeLlmProfileId ? config.apiKey : env.MELO_API_KEY || env.OPENAI_API_KEY || config.apiKey,
    baseUrl: config.activeLlmProfileId ? config.baseUrl : env.MELO_BASE_URL || env.OPENAI_BASE_URL || config.baseUrl,
    model: config.conversationModelSelected ? config.model : config.activeLlmProfileId ? '' : env.MELO_MODEL || '',
  };
  const isRemoteChannel = background && Boolean(channelContext?.channelId);


  /**
   * Turn-level bindings the graph nodes read (architecture B2). Built after
   * every reassignment above (context, home, onDelta), so each node sees the
   * same values its former closure did. Nodes destructure what they use and
   * never assign back (enforced when they were moved; see B2 in
   * docs/architecture-optimization-plan-20261020.md).
   * @typedef {object} TurnContext
   * @property {*} context request context: env, budget, capability scope, request identity
   * @property {*} home Melo home of this request
   * @property {*} env context.env
   * @property {*} config model / connector configuration snapshot
   * @property {*} state persisted desktop state snapshot
   * @property {*} chat the conversation being answered
   * @property {*} workspace workspace snapshot (root path, files, command templates)
   * @property {*} connectors available connectors (filtered per agent inside prepare)
   * @property {*} skills available skills (filtered per agent inside prepare)
   * @property {*} latestUserMessage text of the turn being answered
   * @property {*} agentId requested agent id
   * @property {*} imageTask pre-resolved image task, or null
   * @property {*} teamPlan pre-resolved team plan, or null
   * @property {*} onImageTaskResolved image task callback
   * @property {*} onImageProgress image progress callback
   * @property {*} background true for remote-channel / background turns
   * @property {*} channelContext remote channel routing context, or null
   * @property {*} isRemoteChannel background && channelContext.channelId
   * @property {*} signal AbortSignal of the request
   * @property {*} onDelta streaming text callback (wrapped to stop the first-token timer)
   * @property {*} onUrgentNotice for a channel without a stream: sends the advice to get help before the answer is ready
   * @property {*} onReasoningDelta streaming reasoning callback
   * @property {*} sseEmitter (type, value) => void progress / reply event sink
   * @property {*} providerProfile provider tuning profile name
   * @property {*} voiceTurn true when the turn was spoken in a live voice call
   * @property {*} suggestNext whether this answer may offer messages to send next (a window with buttons only)
   * @property {*} canAsk whether the model has room to ask the user something (askUser.js)
   * @property {*} pendingAnswer resolves saved work only after the recipient is known (pendingQuestion.js)
   * @property {*} _dependencies test injection: createReply, getEmbedding
   * @property {*} budget armed run budget shared by the whole turn
   * @property {*} createReply metered model call (budget accounting, first-token timer, receipts into modelResponses)
   * @property {*} modelResponses provider receipts of this turn (appended by createReply)
   * @property {*} embedQuery embedding function (injectable)
   * @property {*} contextBudget resolved prompt / history token budget
   * @property {*} turnContextPlacement 'message' (default) or 'system'
   * @property {*} promptDebug MELO_PROMPT_DEBUG=1
   * @property {*} modelOverrides { apiKey, baseUrl, model } after env / profile resolution
   * @type {TurnContext}
   */
  const turn = {
    context,
    home,
    env,
    config,
    state,
    chat,
    workspace,
    connectors,
    skills,
    latestUserMessage,
    agentId,
    imageTask,
    teamPlan,
    onImageTaskResolved,
    onImageProgress,
    background,
    channelContext,
    isRemoteChannel,
    userSignal,
    signal,
    onDelta,
    onUrgentNotice,
    onReasoningDelta,
    sseEmitter,
    providerProfile,
    voiceTurn: voiceTurn === true,
    suggestNext: state.settings?.localPreferences?.suggestNext !== false && !background && voiceTurn !== true && roomForChoices(contextBudget.inputLimit),
    canAsk: roomForChoices(contextBudget.inputLimit),
    pendingAnswer, workGrants,
    _dependencies,
    budget,
    createReply,
    modelResponses,
    embedQuery,
    contextBudget,
    turnContextPlacement,
    promptDebug,
    modelOverrides,
  };

  const graph = createStateGraph({
    start: 'prepare',
    nodes: {
      // ── prepare ── moved verbatim to ./execution/prepareNode.js (B2)
      'prepare': createPrepareNode(turn),

      // ── invoke-model ── moved verbatim to ./execution/invokeModelNode.js (B2)
      'invoke-model': createInvokeModelNode(turn),

      // ── finalize ── moved verbatim to ./execution/finalizeNode.js (B2)
      'finalize': createFinalizeNode(turn),
    },
  });

  try { return await runStateGraph(graph, {
    config,
    state,
    chat,
    workspace,
    connectors,
    skills,
    latestUserMessage,
    agentId,
    channelContext,
  }); } finally { deadline.dispose(); endTaskPermissions(context); endTaskToolPermissions(context); }
}
