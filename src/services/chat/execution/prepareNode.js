import { requestAllowsTool } from '../../../../shared/agent/retrieval/requestPolicy.js';
import { readFlag } from '../../../../shared/agent/interpretation/reading.js';
import { denialKey } from '../../../../shared/agent/retrieval/toolNeeds.js';
import { continuedRequest, withEarlierRequest } from '../../../../shared/agent/retrieval/continuation.js';
import { delegationTargetIds, scopeDelegationTools } from '../../../agents/delegationTargets.js';
import { seesPictures, visionConnection } from '../../../images/imageSettings.js';
import { messagesHaveInputImages } from '../../../openai.js';
import { inferImageTask } from '../imageTask.js';
import { createTurnToolPolicy } from './turnToolPolicy.js';
import { getEmbedding, createRecallQuery } from '../../../memory/embeddings.js';
import { isStandaloneGreeting } from '../../../../shared/agent/greeting.js';
import { UNATTENDED_INSTRUCTION } from '../../../safety/unattended.js';
import { voiceTurnInstruction } from '../../../../shared/agent/voiceTurn.js';
import { buildSharedSearchPlan } from '../../../retrieval/sharedSearchPlan.js';
import { resolveHostedSearchCapability } from '../../search/hostedSearchCapability.js';
// Chat execution graph — `prepare` node (architecture B2, 2026-10-20).
// Mechanical move out of chatExecutionRunner.js: the body below is the
// original node body, unchanged except for one indentation level. The
// runner-scoped bindings it closed over arrive through the turn object and
// are destructured under their original names; none is reassigned inside the
// node (checked by scope analysis before the move), so this is equivalent to
// the closure it replaces.
import { readExecutionContext } from '../executionScenes.js';
import { toolsForCapabilityScope, scopeAllowsTool } from '../../../domain/agent/capabilityScope.js';
import { hasMemoryCandidates } from '../../../memory/store.js';
import { selectedKnowledge, retrieveKnowledgeContext } from '../knowledgeContext.js';
import { measureStage, measureStageSync } from '../../../runtime/performanceTrace.js';
import { resolveSessionFacts } from '../../../memory/factRecords.js';
import { isLocalChat } from '../../../memory/factPolicy.js';
import { listProjectBook, renderProjectBook } from '../../project/projectMemoryBook.js';
import { listPersonalProfile, renderPersonalProfile } from '../../memory/personalProfile.js';
import { persistCompactSnapshot, persistCompactFailure } from '../derivedState.js';
import { requestIdentity } from '../../../runtime/requestContext.js';
import { estimateMessagesTokens } from '../../../memory/tokenEstimate.js';
import { randomUUID } from 'node:crypto';
import { GRAPH_END } from '../../../agentGraph.js';
import { nowIso } from '../../../shared/helpers.js';
import { findProjectById } from '../../../state/stateLookups.js';
import { effectiveAgentProfile } from '../../../state/agentProfiles.js';
import { updateStateAtomically } from '../../../state/stateStore.js';
import { filterConnectorsForAgent, filterSkillsForAgent, filterMcpToolsForAgent } from '../../../domain/agent/agentTools.js';
import { buildAgentMemoryNodeContext } from '../../agent/agentMemoryContext.js';
import { buildToolRoutingPrompt } from '../../agent/toolRoutingPrompt.js';
import { buildChannelRoutePrompt } from '../../remote/channelRoutePrompt.js';
import { buildModelMessagesFromChat, modelMessageSourceIds, planningMessages } from '../messageBuilder.js';
import { hydrateMessagesForModel } from '../../../media/attachments.js';
import { buildDynamicContext } from '../dynamicContext.js';
import { planChatGraphAction, buildApprovalResponse } from '../chatActionPlanning.js';
import { buildReActPromptSections, buildLanguageConstraint } from '../systemPrompt.js';
import { MODE_DEFS } from '../../../domain/chat/modeDefs.js';
import { summarizeConnectorPrompts } from '../../connector/connectorPrompts.js';
import { summarizeSkillsPrompts } from '../../skill/skillPrompts.js';
import { buildProjectContextSection } from '../../project/projectContext.js';
import { readRepositoryGuidance, repositoryGuidanceSection } from '../../project/repositoryGuidance.js';
import { applyCodingBudget, codingPracticeInstructions } from '../codingProject.js';
import { completionSummary } from '../../../../shared/agent/completion.js';
import { normalizeApproval, normalizeApprovals } from '../../../domain/approval/approvalService.js';
import { bindConnectorApproval, checkConnectorApproval } from '../../approval/connectorAuthority.js';
import { sealSupplements } from '../supplements.js';
import { turnNeedsMessage } from '../../../runtime/turnAccess.js';
import { serverText } from '../../../shared/serverText.js';
import { normalizeAssistantReplyForConversation } from '../../../domain/message/messageBlocks.js';
import { buildCitationInstructions } from '../../viz/citation.js';
import { selectTurnSkills } from '../../../agents/skillMatcher.js';
import { recallSkills } from '../../../agents/skillRecall.js';
import { localFamilyDecides } from '../../../../shared/agent/interpretation/modes.js';
import { wantedToolGroups, nextActivatedGroups, selectStableTools } from '../../../tools/toolGroups.js';
import { buildSkillTool } from '../../../agents/skillExecutor.js';
import { planIncrementalCompact, compactConversationDetailed, formatCompactContextBlock, buildRecentWindow } from '../../../memory/contextCompact.js';
import { formatSessionMemoryBlock, selectSessionMemoryFacts } from '../../../memory/sessionMemory.js';
import { shouldInjectToolsPrompt } from '../../../tools/systemPrompt.js';
import { appendCompactCard, replaceCardSummary, ledgerCards, ledgerDigest, renderCompactLedger, degradedCardForUpgrade, noteCardUpgradeAttempt } from '../../../memory/compactLedger.js';
import { buildTopicExcerpts } from '../topicExcerpts.js';
import { buildDateChangeNote } from '../dateContext.js';
import { getAllTools } from '../../../tools/registry.js';
import { toolsForAgent as mcpToolsForAgent } from '../../../tools/mcpRegistry.js';
import { fitRequestContext, requiredPromptTokens, effectiveHistoryWindow } from '../contextBudget.js';
import { toolProtocolFor } from '../../../tools/functionCalling.js';

// ── prepare ────────────────────────────────────────────────────────────
// Combines the old classify-intent / resolve-agent / resolve-channel-route
// / recall-memory / collect-observations / plan-actions /
// compose-system-prompt nodes into a single parallel-aware step.
//
// Execution order:
//   1. Resolve the agent, channel and recent message window.
//   2. buildDynamicContext reads workspace files / connectors
//   3. Inline: plan-actions, optional queue-approval (early exit), then
//      recall memory only when useful, then compose the final system prompt
export function createPrepareNode(turn) {
  const { _dependencies, agentId, canAsk, channelContext, chat, config, connectors, context, contextBudget, createReply, embedQuery, env, home, isRemoteChannel, latestUserMessage, modelOverrides, promptDebug, signal, skills, sseEmitter, state, suggestNext, turnContextPlacement, voiceTurn, workspace } = turn;
  return async function prepare() {
    // ── 1. Sync setup ──────────────────────────────────────────────────
    const modeDef = MODE_DEFS.find(mode => mode.id === chat.mode) || MODE_DEFS[0];
    const project = findProjectById(state, chat.projectId);
    const activeAgentProfile = effectiveAgentProfile(state, agentId, project?.id || null);
    // The turn runs on the model the conversation or its Agent names. Automatic
    // selection between models was retired by product decision; until
    // 2026-11-14 a routing session was still created here on every turn, forced
    // to "fixed", and consulted in fourteen places of the loop that could not
    // act on it. A saved `smartRouting` policy or a chat left on "smart" is
    // ignored (chatExecutionRunner.test.js keeps three cases of that).
    signal?.throwIfAborted();
    const agentConnectors = filterConnectorsForAgent(connectors, activeAgentProfile);
    const agentScopedSkills = filterSkillsForAgent(skills, activeAgentProfile);
    const requestToolPolicy = context.requestToolPolicy || {};
    const toolsProhibited = requestToolPolicy.toolsForbidden === true;
    const materials = context.turnMaterials;
    const ambientAllowed = source => activeAgentProfile.capabilities?.[source] !== false &&
      context.capabilityScope?.capabilities?.[source] !== false && materials.allows(source,requestToolPolicy);
    const projectAllowed = !isRemoteChannel && activeAgentProfile.contextSources?.projects !== false && ambientAllowed('readFiles');
    const skillsByMeaning = localFamilyDecides(config.interpretation, env.MELO_INTERPRETATION, 'skills');
    // "Try again" names no skill. The task it resumes does; when nothing says whether a message resumes one, the message before it counts too.
    const asked = context.interpretation?.text === latestUserMessage ? context.interpretation : null;
    const skillText = continuedRequest(latestUserMessage, chat.messages, asked)?.task
      ?? (readFlag(asked, 'continuation', 'continuesPrevious') === false ? latestUserMessage : withEarlierRequest(latestUserMessage, chat.messages));
    const recalled = agentScopedSkills.length && skillsByMeaning
      ? await measureStage('skills.recall', () => recallSkills(agentScopedSkills, skillText)) : [];
    const turnSkills = selectTurnSkills(agentScopedSkills, skillText, { recalled, byMeaning: skillsByMeaning });
    const channelPrompt = buildChannelRoutePrompt({ chat, channelContext, profile: activeAgentProfile });

    const toolRoutingPrompt = buildToolRoutingPrompt({ activeAgentProfile, agentConnectors });

    // Sync context assembly. Remote channels skip project and connector detail; the owner's skills are theirs too.
    const projectContext = projectAllowed ? materials.retain('readFiles',buildProjectContextSection(project, activeAgentProfile)) : '';
    const connectorPrompts = isRemoteChannel ? '' : summarizeConnectorPrompts(agentConnectors);
    const skillsPrompts = summarizeSkillsPrompts(turnSkills.inPrompt);
    // Attachment externalization (design §2.3): file-backed attachments are
    // read back into data URLs once per turn for the model window only. The
    // view spreads `chat` lazily so compaction fields set later in this
    // node are still seen; the persisted chat keeps its small file URLs.
    const modelHistory = await hydrateMessagesForModel(chat.messages, { home });
    const modelChat = () => ({ ...chat, messages: modelHistory });
    // Protocol adapter (design audit E1): earlier replies persist a
    // protocol-neutral tool chain; with MELO_TOOL_CHAIN_HISTORY=1 (or
    // `config.toolChainHistory === true`) it is rendered back into the
    // active protocol's shape so a chat continues after a provider switch.
    // Default off: history stays prose-only, as before.
    const refersToPrevious = readFlag(asked, 'continuation', 'refersToPreviousAttachment');
    const showsPictures = seesPictures(config, modelOverrides.model || activeAgentProfile.model || config.model);
    const toolChainProtocol = env.MELO_TOOL_CHAIN_HISTORY === '1'
      ? toolProtocolFor({ ...config, baseUrl: modelOverrides.baseUrl, toolCalling: env.MELO_FUNCTION_CALLING || config.toolCalling })
      : null;
    let modelMessages = buildModelMessagesFromChat(modelChat(), { windowTokens: contextBudget.windowTokens, toolChainProtocol, refersToPrevious, seesPictures: showsPictures });
    const searchCapability = _dependencies.searchCapability || await resolveHostedSearchCapability({ ...config,
      apiKey: modelOverrides.apiKey ?? config.apiKey, baseUrl: modelOverrides.baseUrl || config.baseUrl,
      model: modelOverrides.model || activeAgentProfile.model || config.model });
    const mcpTools = mcpToolsForAgent(activeAgentProfile);
    const planningTools=[...getAllTools(),...mcpTools].filter(tool=>scopeAllowsTool(context.capabilityScope,tool)).map(tool=>tool.id);
    let searchPlan = buildSharedSearchPlan({ latestUserMessage, modelMessages: planningMessages(modelMessages), config, interpretation: context.interpretation,
      capabilities: { executors: planningTools,
        grants: planningTools,
        hostedSearch: searchCapability.status, browserSearch: true } });

    // ── 2. Workspace context ───────────────────────────────────────────
    const newest = chat.messages.at(-1);
    const carriedUserId = newest?.role === 'user' && newest.id && modelMessageSourceIds(modelMessages).includes(newest.id)
      ? newest.id : null;
    const dynamicContext = isRemoteChannel ? ''
      : await buildDynamicContext(state, chat, workspace, agentConnectors.filter(c=>c.id!=="artifacts"), latestUserMessage, {includePreview:false,carriedUserId});
    const allowLiveSpeech = isStandaloneGreeting({ text: latestUserMessage, messages: chat.messages, compactSummary: chat.compactSummary });
    sseEmitter?.('speech_policy', { allowLiveSpeech });

    // ── 3. Plan actions (needs agentConnectors resolved above) ─────────
    const plannedAction = planChatGraphAction({
      latestUserMessage,
      activeAgentProfile,
      agentConnectors,
      requestToolPolicy,
      chat,
    });

    if (plannedAction?.requiresApproval) {
      const approval = normalizeApproval({
        id: randomUUID(),
        kind: plannedAction.kind,
        title: plannedAction.title,
        description: plannedAction.description,
        payload: { ...plannedAction.payload, chatId: chat.id, execution: requestIdentity(context) },
        projectId: chat.projectId || null,
        chatId: chat.id,
        status: 'pending',
        createdAt: nowIso(),
        updatedAt: nowIso(),
      });
      // Bind the endpoint the user addressed. A replacement installed while
      // this request waits for the state queue must not inherit the approval.
      bindConnectorApproval(state, approval);
      await updateStateAtomically(latest => {
        if (!latest.chats.some(entry => entry.id === chat.id)) throw new Error('Chat not found.');
        signal?.throwIfAborted();
        if (approval.kind === 'external-tool') checkConnectorApproval(latest, approval);
        // This branch ends the turn without a model step to read any new limit.
        sealSupplements(chat.id, context);
        if (turnNeedsMessage(requestToolPolicy) || requestToolPolicy.contextOnly ||
            !requestAllowsTool('bash', requestToolPolicy) ||
            (approval.kind === 'external-tool' && (requestToolPolicy.fetchForbidden || requestToolPolicy[denialKey('network')]))) {
          throw Object.assign(new Error(serverText('approvalNotPermitted')), {code:'REQUEST_TOOL_DENIED'});
        }
        latest.approvals = normalizeApprovals([approval, ...latest.approvals]);
      }, home ? { home } : {});

      const normalizedReply = normalizeAssistantReplyForConversation(
        buildApprovalResponse(plannedAction, approval),
        { channelKind: isRemoteChannel ? 'remote' : 'desktop' },
      );
      const completion = { version: 1, kind: 'action', outcome: 'needs_user', goalState: 'unverified',
        reason: 'APPROVAL_PENDING', completedSteps: 0, evidenceIds: [] };
      normalizedReply.completion = { ...completion, summary: completionSummary(completion, latestUserMessage, config.replyLanguage) };
      return { normalizedReply, next: GRAPH_END };
    }

    // ── 4. Auto-compact check ─────────────────────────────────────────
    // Runs for ALL channels once the pending history (after the last
    // compact boundary) would no longer fit the sliding window. The
    // trigger is derived from the same budget as the window and the
    // request fitter (resolveContextBudget), so history can no longer
    // fall into a gap where it is neither sent nor summarised
    // (2026-10-17 audit P0-2). Remote channels are included; the
    // MAX_COMPACT_FAILURES circuit breaker still guards against a
    // hot-loop of failed summaries.
    const hasModelConfig = Boolean(
      config.authMode === 'codex' ||
      config.apiKey ||
      (config.authMode === 'local' && config.baseUrl),
    );

    let compactedThisTurn = false;
    // History window actually available this turn (audit L4): starts at the
    // nominal window and shrinks once the required prompt is measured.
    let historyWindowTokens = contextBudget.windowTokens;
    let compactPasses = 0;
    const runCompact = async compactPlan => {
      // Each pass gets its own stage id: a scene stage is frozen once it
      // reaches a terminal status, so a failed first pass and the forced
      // second pass would otherwise share (and lose) one spinner (audit U2).
      const stageId = compactPasses++ === 0 ? 'compact:running' : `compact:running:${compactPasses}`;
      const stage = { kind: 'pipeline', id: stageId, module: 'compute', messageId: 'stage.compact' };
      sseEmitter?.('execution_event', { ...stage, status: 'running', outputMessageId:'output.compactStart',outputMessageParams:{count:compactPlan.compactedCount} });
      const fail = async () => {
        // Persisted (audit L5): the MAX_COMPACT_FAILURES breaker only
        // trips when failures survive the turn.
        chat.compactFailures = (chat.compactFailures || 0) + 1;
        await persistCompactFailure(chat, { home }).catch(() => {});
        sseEmitter?.('execution_event', { ...stage, status: 'failed', outputMessageId:'output.compactFailure',outputMessageParams:{count:chat.compactFailures} });
      };
      try {
        const { summary, source } = await compactConversationDetailed(compactPlan.messages, {
          config, signal, previousSummary: compactPlan.previousSummary, _createReply: createReply,
        });
        if (summary) {
          // Ledger (design 1D-2): the chunk becomes one appended topic
          // card; compactSummary is re-rendered from the cards. Provenance
          // (audit C-6): a 'rule' card is a degraded fallback — the chat
          // keeps moving, the header says so and the next turns retry the
          // model (see upgradeDegradedCompact below).
          appendCompactCard(chat, compactPlan, { summary, source: source || 'cloud' });
          if (source === 'rule') {
            process.stderr.write(`[compact] chat ${chat.id}: summarising model unavailable, using extractive fallback for ${compactPlan.compactedCount} messages\n`);
            sseEmitter?.('execution_event', { kind: 'pipeline', id: 'compact:degraded', module: 'compute', messageId: 'stage.degraded', status: 'completed', outputMessageId: 'output.degraded' });
          }
          // Persist so the summary survives restarts.
          await persistCompactSnapshot(chat, compactPlan, { home });
          modelMessages = buildModelMessagesFromChat(modelChat(), { windowTokens: historyWindowTokens, toolChainProtocol, refersToPrevious, seesPictures: showsPictures });
          compactedThisTurn = true;
          sseEmitter?.('execution_event', { ...stage, status: 'completed', outputMessageId:'output.compactDone',outputMessageParams:{count:compactPlan.coveredCount || compactPlan.messages.length} });
          return true;
        }
        await fail();
      } catch (error) {
        if (signal?.aborted) {
          sseEmitter?.('execution_event', { ...stage, status: 'cancelled', outputMessageId: 'output.aborted' });
          throw signal.reason || error;
        }
        await fail();
      }
      return false;
    };

    // Retry the model for a degraded (extractive) card: re-summarise that
    // card's own message range once per turn, at most 3 times per card,
    // with a short timeout so a still-unreachable model cannot stall the
    // reply (audit L6/L7: the range is the card's, the replacement is that
    // card, and the chat-level source follows the newest card).
    const upgradeDegradedCompact = async () => {
      if (!hasModelConfig) return;
      const target = degradedCardForUpgrade(chat);
      if (!target) return;
      const cards = ledgerCards(chat);
      const fromIndex = target.fromMessageId ? chat.messages.findIndex(message => message.id === target.fromMessageId) : 0;
      const toIndex = chat.messages.findIndex(message => message.id === target.toMessageId);
      if (fromIndex < 0 || toIndex < fromIndex) return;
      const range = chat.messages.slice(fromIndex, toIndex + 1);
      noteCardUpgradeAttempt(chat, target.id);
      const snapshot = { boundaryId: chat.compactBoundaryMessageId, compactedCount: chat.compactedMessageCount };
      // A range the summariser cannot take in one request (a legacy card
      // without a start, or a chunk from a larger budget) stays extractive.
      if (estimateMessagesTokens(range) * 4 / 3 > contextBudget.compactChunkTokens) {
        await persistCompactSnapshot(chat, snapshot, { home, upgrade: true });
        return;
      }
      const controller = new AbortController();
      const onAbort = () => controller.abort(signal?.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => controller.abort(new Error('compact upgrade timed out')), 20_000);
      try {
        // Earlier cards are background only, so the upgraded card does not
        // restate them.
        const previousSummary = ledgerDigest(cards.slice(0, cards.findIndex(card => card.id === target.id)));
        const { summary, source } = await compactConversationDetailed(range, { config, signal: controller.signal, previousSummary, _createReply: createReply });
        if (summary && source === 'cloud') {
          replaceCardSummary(chat, target.id, { summary, source: 'cloud' });
          sseEmitter?.('execution_event', { kind: 'pipeline', id: 'compact:upgraded', module: 'compute', messageId: 'stage.restored', status: 'completed', outputMessageId: 'output.restored' });
        }
      } catch (error) {
        if (signal?.aborted) throw signal.reason || error;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
      await persistCompactSnapshot(chat, snapshot, { home, upgrade: true });
    };
    await upgradeDegradedCompact();

    const compactPlan = hasModelConfig
      ? planIncrementalCompact(chat, { triggerTokens: contextBudget.compactTriggerTokens, maxChunkTokens: contextBudget.compactChunkTokens })
      : null;
    if (compactPlan) await runCompact(compactPlan);

    // ── 5. Assemble system prompt ──────────────────────────────────────
    // The ledger is rendered for the prompt at assembly time so the
    // read_history hint only appears when the tool is exposed this turn
    // (audit L18); the persisted compactSummary keeps the full rendering.
    // Re-run after a forced compaction so the new card reaches the prompt.
    let compactContext = '', topicExcerpts = { text: '', cards: [] };
    const refreshCompactContext = ({ readHistory = true } = {}) => {
      const cards = ledgerCards(chat);
      compactContext = cards.length
        ? formatCompactContextBlock(renderCompactLedger(cards, { readHistory }), chat.compactedMessageCount || 0, { source: chat.compactSummarySource || 'cloud' })
        : '';
      // Original text of the ledger cards this message returns to (1D-4).
      topicExcerpts = compactContext ? buildTopicExcerpts(chat, latestUserMessage, { readHistory }) : { text: '', cards: [] };
      if (topicExcerpts.cards.length) sseEmitter?.('execution_event', { kind: 'pipeline', id: 'history:excerpts', module: 'compute', messageId: 'stage.history', status: 'completed', output: topicExcerpts.cards.map(card => `${card.title} (#${card.fromMessageId.slice(0, 8)}…#${card.toMessageId.slice(0, 8)})`).join('\n') });
    };

    // Every skill of this Agent that is not in the prompt already. They are NOT registered globally — we pass them
    // through graph state so the invoke-model loop can resolve them by
    // name alongside the registry. This keeps concurrent chats isolated
    // (each chat sees only its own agent's skills).
    const skillTools = turnSkills.asTools
      .map(buildSkillTool)
      .filter(Boolean);
    // F3 (design 2026-10-17): stdio MCP tools live in their own registry
    // (tools/mcpRegistry.js) and are merged here per agent whitelist, so
    // two agents in parallel chats see disjoint MCP sets. `tool.id` stays
    // `mcp:<server>:<tool>`; the model sees `tool.functionName`
    // (`mcp__server__tool`) and dispatch resolves both.


    // Build tools system prompt — remote channels now get all tools.
    // Stdio MCP tools (`mcp:<server>:<tool>`) are gated by the agent's
    // enabledMcpServerIds whitelist; the default is deny-all so a new
    // agent can't call any MCP without explicit opt-in.  Non-MCP tools
    // pass through filterMcpToolsForAgent untouched.
    let visibleToolIds = new Set();
    let promptTools = [];
    if (!allowLiveSpeech && !toolsProhibited && shouldInjectToolsPrompt({ mode: chat.mode })) {
      const allowedTools = filterMcpToolsForAgent([...getAllTools(), ...mcpTools], activeAgentProfile)
        .filter(tool => !context.unattended || !tool.needsUser);
      const wantedGroups = wantedToolGroups({ searchPlan, env });
      const stableTools = selectStableTools(allowedTools, nextActivatedGroups([], wantedGroups));
      const targets = delegationTargetIds({
        collaboration: activeAgentProfile.collaboration,
        agentId: activeAgentProfile.id,
        agentProfiles: state.agentProfiles,
      });
      const permitted = [...stableTools, ...skillTools].filter(tool => requestAllowsTool(tool, requestToolPolicy));
      promptTools = scopeDelegationTools(toolsForCapabilityScope(permitted, context.capabilityScope), targets);
      visibleToolIds = new Set(promptTools.map(tool => tool.id).filter(Boolean));
    }

    // Standalone greetings need no retrieval or embedding. A short confirmation
    // in an ongoing task ("好" / "ok") still keeps its full context.
    const memoryDenied = !ambientAllowed('knowledgeMemory');
    const skipMemory = activeAgentProfile.contextSources?.memory === false || allowLiveSpeech || memoryDenied;
    // Project memory book + personal profile (design 2B): stable blocks for
    // local chats only — never for a remote channel audience, never when the
    // agent has memory switched off. Their rows are reported in memoryUsage
    // and excluded from the per-turn recall so the corrections group and the
    // Hot Attic do not repeat them; they are NOT recall feedback (bug audit
    // M8: 50 stable rows × every turn made every book row "hot").
    const stableMemoryAllowed = !memoryDenied && !isRemoteChannel && isLocalChat(chat) && activeAgentProfile.contextSources?.memory !== false;
    const projectBook = stableMemoryAllowed && project?.id
      ? measureStageSync('memory.project-book', () => { try { return renderProjectBook(listProjectBook(project.id)); } catch (error) { console.warn(`[memory.book] ${error.message}`); return { text: '', rows: [] }; } })
      : { text: '', rows: [] };
    const personalProfile = stableMemoryAllowed
      ? measureStageSync('memory.personal-profile', () => { try { return renderPersonalProfile(listPersonalProfile()); } catch (error) { console.warn(`[memory.profile] ${error.message}`); return { text: '', rows: [] }; } })
      : { text: '', rows: [] };
    const stableMemoryRows = [
      ...projectBook.rows.map(row => ({ ...row, kind: 'project-book' })),
      ...personalProfile.rows.map(row => ({ ...row, kind: 'personal-profile' })),
    ];
    // Bug audit M9: a fact of this chat that is rendered in a stable block —
    // promoted to the project book / personal profile, or mirrored there as
    // `book:<id>` — is not repeated in the Session Memory block.
    const stableRenderedIds = new Set(stableMemoryRows.map(row => row.id));
    const inStableBlock = f => stableRenderedIds.has(f.id) || stableRenderedIds.has(`book:${f.id}`);
    const sessionFacts = skipMemory ? [] : selectSessionMemoryFacts(resolveSessionFacts(chat,activeAgentProfile?.id).filter(f => !inStableBlock(f)));
    const sessionMemoryBlock = formatSessionMemoryBlock(sessionFacts);
    const memoryRendered = sessionFacts.map(f=>({
      id:f.id,text:f.fact,kind:'session-fact',renderedText:`- [${f.category}] ${f.fact}`,
    }));
    memoryRendered.push(...stableMemoryRows);
    const excludedFacts = [...sessionFacts, ...stableMemoryRows];
    // audit C-12: bound the query embedding (worker default is 60s); recall
    // degrades to keyword matching rather than stalling the whole turn.
    const useKnowledge = !isRemoteChannel && !memoryDenied && activeAgentProfile.contextSources?.knowledge !== false;
    const hasKnowledge = useKnowledge && selectedKnowledge(state,chat).length > 0;
    const needsVector = !skipMemory && (embedQuery !== getEmbedding || hasKnowledge || hasMemoryCandidates(context.home) !== false);
    const shared = needsVector && hasKnowledge && embedQuery === getEmbedding ? createRecallQuery(latestUserMessage) : null;
    const [queryEmbedding, selectedMaterials, executionHistory, codingProject] = await Promise.all([
      !needsVector ? null : measureStage('memory.embedding', () => Promise.race([
        shared?.vector ?? embedQuery(latestUserMessage,config),
        new Promise(resolve => { const t = setTimeout(() => resolve(null), 2500); t.unref?.(); }),
      ])).catch(()=>null),
      hasKnowledge ? retrieveKnowledgeContext({state,chat,home:context.home,query:latestUserMessage,signal,provider:shared?.knowledge,
        onRetrieved:rows=>sseEmitter?.('execution_event',{kind:'pipeline',id:'knowledge:retrieval',module:'compute',messageId: 'stage.knowledge',status:'completed',output:rows.map(r=>`${r.title} [${r.start}-${r.end}]`).join('\n')})}) : '',
      readExecutionContext(context.home, chat, { excludedRunId: context.runId, enabled: !memoryDenied && !isRemoteChannel && activeAgentProfile.contextSources?.memory !== false }),
      projectAllowed && project && workspace?.rootPath && materials.allows('readFiles')
        ? readRepositoryGuidance(workspace.rootPath).catch(error => { console.warn(`[coding.guidance] ${error.message}`); return null; })
        : null,
    ]);
    signal?.throwIfAborted();
    // Remote audience boundary (design §3.4 M7): the channel name reaches
    // the store so audience=local rows are dropped in SQL, not only by the
    // JS `canRecallMemory` filter. Desktop/mobile owner chats pass 'desktop'.
    const memoryAudience = isRemoteChannel ? String(channelContext?.channelId || chat.source || 'remote')
      : (isLocalChat(chat) ? 'desktop' : String(chat.source || 'remote'));
    const memoryContext = skipMemory ? '' : measureStageSync('memory.recall', () => buildAgentMemoryNodeContext({
      state,chat,latestUserMessage,activeAgentProfile,project,queryEmbedding,env,audience:memoryAudience,
      // audit C-12: exclude from recall only the messages that will actually
      // be sent — a preliminary history-only fit, not the wider pre-fit window.
      includedMessageIds:modelMessageSourceIds(fitRequestContext({ sections: [], messages: modelMessages, ...contextBudget }).messages), excludedFacts,
      onRecall:rows=>memoryRendered.push(...rows),
    }));

    // Demon authoring is temporarily retired (user request, 2026-10-07).
    // Existing saved visualizations remain readable. File citations are
    // independent of that retired toggle and retain their existing UI.
    const vizInstructions = '';
    const hasProjectFiles =
      projectAllowed &&
      Array.isArray(workspace?.filePaths) &&
      workspace.filePaths.length > 0;
    const citationInstructions = buildCitationInstructions({
      enabled: !isRemoteChannel,
      isRemoteChannel,
      hasProjectFiles,
    });

    refreshCompactContext({ readHistory: visibleToolIds.has('read_history') });
    // Coding project (coding plan 2026-11-28): a project chat whose working directory lies in a git
    // repository. It runs with the coding limits and reads the repository's AGENTS.md / CLAUDE.md;
    // the task space lists the files that were read.
    if (codingProject) {
      applyCodingBudget(context.budget);
      if (codingProject.files.length) sseEmitter?.('execution_event', { kind: 'pipeline', id: 'project:guidance', module: 'compute', messageId: 'stage.repositoryGuidance', status: 'completed',
        output: codingProject.files.map(file => `${file.path}${file.skipped ? ' (over 32 KB, not read)' : file.duplicate ? ' (same text as above)' : file.truncated ? ' (cut at 32 KB)' : ''}`).join('\n') });
    }
    // Measure the actual initial presentation (including routing, asking and
    // deferred definitions) BEFORE shrinking history or writing a summary.
    // Only materialized text crosses the graph: invocation recreates its own
    // call IDs, checks live restrictions again, and may change the catalog.
    const selectedModel = modelOverrides.model || activeAgentProfile.model || config.model;
    const initial = createTurnToolPolicy({
      graphState: { activeAgentProfile, allowLiveSpeech, skillTools, mcpTools, promptTools, searchPlan,
        visibleToolIds: [...visibleToolIds], promptSections: [{ id: 'tools', text: '' }] },
      context, config, env, latestUserMessage, assignments: [], messages: chat.messages, inputTokens: contextBudget.inputLimit,
      teamTask: state.tasks?.find(t => t.execution?.requestId === context.requestId && t.execution?.teamPlan),
      teamPlan: turn.teamPlan,
      delegatedModelConfig: { ...config, ...modelOverrides, model: selectedModel, modelResolvedForTurn: true },
      vision: messagesHaveInputImages(modelMessages) ? visionConnection(config, { ...modelOverrides, model:selectedModel }) : null,
      task: requestAllowsTool('image', requestToolPolicy) ? inferImageTask(latestUserMessage, modelMessages, turn.imageTask, context.interpretation) : null,
    }).round();
    const toolDefinitions = initial.roundSession.definitions;
    const toolsPrompt = initial.sections.find(section => section.id === 'tools')?.text || '';
    const guidance = repositoryGuidanceSection(codingProject);
    materials.retain('readFiles', guidance);
    for (const value of [projectBook.text, personalProfile.text, sessionMemoryBlock, memoryContext, selectedMaterials, executionHistory]) {
      materials.retain('knowledgeMemory', value);
    }
    const buildPromptSections = () => buildReActPromptSections({
      config,
      profile: activeAgentProfile,
      modePrompt: modeDef.prompt,
      codingPractice: codingProject && !toolsProhibited ? codingPracticeInstructions(codingProject.gitRoot) : '',
      repositoryGuidance: guidance,
      projectContext,
      projectMemoryBook: projectBook.text,
      personalProfile: personalProfile.text,
      selectedMaterials,
      channelPrompt,
      memoryContext,
      toolRoutingPrompt: allowLiveSpeech ? '' : toolRoutingPrompt,
      connectorPrompts: allowLiveSpeech ? '' : connectorPrompts,
      skillsPrompts,
      dynamicContext,
      compactContext,
      topicExcerpts: topicExcerpts.text,
      toolsPrompt,
      toolsProhibited,
      executionHistory,
      sessionMemoryBlock,
      languageConstraint: buildLanguageConstraint(latestUserMessage, config.replyLanguage),
      dateContext: buildDateChangeNote(chat.messages),
      vizInstructions,
      citationInstructions,
      kind: 'chat',
      isRemoteChannel,
      canAsk,
      suggestNext,
    })
      // Live voice call (2026-11-16): this turn only, beside the user's words, in the
      // Agent's speaking style when its card sets one (shared/agent/voiceTurn.js).
      .concat(voiceTurn ? [{ id: 'voice-turn', text: voiceTurnInstruction(latestUserMessage, { style: activeAgentProfile.voicePersonality }), required: true, placement: 'turn' }] : [])
      .concat(context.unattended ? [{ id: 'unattended', text: UNATTENDED_INSTRUCTION, required: true, placement: 'turn' }] : [])
      .concat(initial.sections.filter(section => section.id === 'adaptive-routing'));
    let promptSections = buildPromptSections();
    // Budget math (audit L4): measure what the request needs before any
    // history — required sections plus tool definitions — and shrink the
    // history window to what the input limit really leaves. With a local
    // 16k input and ~7.5k of required prompt the nominal 12k window used
    // to be cut back by the fitter, dropping history the compaction
    // trigger had never seen. When the effective window is smaller the
    // pending history is compacted against it now, in the turn, instead
    // of after the loss.
    const requiredTokens = requiredPromptTokens({ sections: promptSections, toolDefinitions });
    historyWindowTokens = effectiveHistoryWindow(contextBudget, requiredTokens);
    if (historyWindowTokens < contextBudget.windowTokens) modelMessages = buildModelMessagesFromChat(modelChat(), { windowTokens: historyWindowTokens, toolChainProtocol, refersToPrevious, seesPictures: showsPictures });
    const fit = () => fitRequestContext({ sections: promptSections, messages: modelMessages, toolDefinitions, ...contextBudget, turnContextPlacement, preserveHistory: compactedThisTurn });
    let preparedRequest = fit();
    // The fitter knows exactly what the optional recall blocks took; the
    // history window is refined to the room that is actually left.
    const historyRoom = () => contextBudget.inputLimit - (preparedRequest.diagnostics.inputTokens - estimateMessagesTokens(preparedRequest.messages)) - 512;
    historyWindowTokens = Math.max(1024, Math.min(historyWindowTokens, historyRoom()));
    // Safety net for P0-2 / audit L4: when the fitter had to drop history
    // (the prompt + tools left less room than the nominal window assumed),
    // summarise the overflow now instead of silently losing it, keeping
    // exactly the recent turns that fit the effective window. One forced
    // pass per turn; the circuit breaker inside planIncrementalCompact
    // still applies. The prompt is rebuilt so the new card is in it.
    if (preparedRequest.diagnostics.droppedMessages > 0 && hasModelConfig && !compactedThisTurn) {
      const keep = Math.max(2, buildRecentWindow(chat.messages, historyWindowTokens, 2).length);
      const forcedPlan = planIncrementalCompact(chat, { triggerTokens: 0, minKeep: keep, maxChunkTokens: contextBudget.compactChunkTokens });
      if (forcedPlan && await runCompact(forcedPlan)) {
        refreshCompactContext({ readHistory: visibleToolIds.has('read_history') });
        promptSections = buildPromptSections();
        preparedRequest = fit();
        historyWindowTokens = Math.max(1024, Math.min(historyWindowTokens, historyRoom()));
      }
    }
    if (preparedRequest.diagnostics.droppedMessages > 0) {
      process.stderr.write(`[prompt-budget] chat ${chat.id}: ${preparedRequest.diagnostics.droppedMessages} history message(s) did not fit the request (inputTokens≈${preparedRequest.diagnostics.inputTokens}, limit ${contextBudget.inputLimit})\n`);
    }
    preparedRequest.diagnostics.requiredTokens = requiredTokens;
    preparedRequest.diagnostics.historyWindowTokens = historyWindowTokens;
    if (promptDebug) process.stdout.write(`[prompt-budget] ${JSON.stringify(preparedRequest.diagnostics)}\n`);

    return {
      allowLiveSpeech,
      promptSections: preparedRequest.sections.filter(section => section.id !== 'adaptive-routing'),
      promptDiagnostics: preparedRequest.diagnostics,
      memoryRendered,
      memoryUsage: [],
      modelMessages: preparedRequest.messages,
      memoryContext,
      dynamicContext,
      projectContext,
      activeAgentProfile,
      skillTools,
      mcpTools,
      promptTools,
      searchPlan,
      visibleToolIds: [...visibleToolIds],
      codingProject: codingProject ? { gitRoot: codingProject.gitRoot, files: codingProject.files } : null,
      next: 'invoke-model',
    };
  };
}
