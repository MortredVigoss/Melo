import { imageSelection, imageReferenceScope } from '../../../shared/agent/imageSelection.js';
import { captureBehavior } from '../../runtime/runtimeBehavior.js';
import { replyLocale } from '../../../shared/agent/locale.js';
import { familyReading } from '../../../shared/agent/interpretation/reading.js';
import { executionMessage } from '../../../shared/agent/runtimeMessages.js';
import { connectionForModel } from '../../../shared/agent/modelCapabilities.js';
import { completionResult } from '../../../shared/agent/completion.js';
import { sealSupplements, supplementPolicy, remoteMediaSignal } from './supplements.js';
import { hasPerformanceTrace, measureStage, withPerformanceTrace } from '../../runtime/performanceTrace.js';
import { conversationConfig, selectedMaterials, turnModel, continuationKey } from './conversationSelection.js';
import { visionConnection, checkMaskSource } from '../../images/imageSettings.js';
import { createExecutionRecorder } from './executionScenes.js';
import { chatWorkspacePath } from '../workspace/toolWorkspace.js';
import { persistSessionMemorySnapshot } from './derivedState.js';
import { createRequestContext, requestIdentity } from '../../runtime/requestContext.js';
import { runWithRequestContext } from '../../runtime/requestScope.js';
import { MELO_CLOSING } from '../../runtime/liveRuns.js';
import { validateChatRequest } from './requestContract.js';
import { turnDelivery, turnLifecycle } from '../../../shared/agent/turnLifecycle.js';
import { requireOpenTurn } from './turnState.js';
import { getScheduledTasks } from '../task/scheduledTasks.js';
import { clearPendingWork, readPendingWork, savePendingWork } from './pendingQuestion.js';
import { beginChatRun, completeChatRun, interruptChatRun } from './turnLedger.js';
import { recordFailure } from '../../runtime/failureCounters.js';
import { precompactIfNeeded } from './compactScheduler.js';
import { readingConnection, persistResumedTask, readTurn, turnModes } from './interpretation/turnReading.js';
import { imageFollowUpAttachments, restoreImageRetry, persistResolvedImageTask, persistImageProgress } from './imageTurnState.js';
import { persistToolTrace, readToolTrace, buildToolTraceMessage } from './toolTraceReplay.js';
import { withElevationSurface } from '../../domain/agent/capabilityScope.js';
import { activeGrantsFor, releaseRunGrants } from '../agent/capabilityElevation.js';
// sendChatMessage entry — sub-phase 7d-5δ commit 8f of the desktopStore
// decomposition. byte-for-byte port (CLAUDE.md §5).
//
// `sendChatMessage` is the chat panel's main HTTP entry: it loads state,
// composes the user-message record, persists it, drives the chat
// execution graph, persists the assistant reply, and kicks off three
// fire-and-forget post-reply tasks (memory extraction + skill proposal
// scan + plugin hook). Used by `/api/chat/send(/stream)` in server.js
// (and a couple of internal call sites in desktopStore that proxy
// through it for approval-execution paths).
//
// Members shipped together:
//   • extractUrlAttachmentsFromText (3 lines, sendChatMessage-private)
//   • isAbortError (7 lines, sendChatMessage-private)
//   • sendChatMessage (the export)
//
// All other LOCAL deps from the original desktopStore form were
// extracted to leaf modules in earlier 7d-5δ commits (8a–8e). Nothing
// here imports back from desktopStore.js, so the runner / bootstrap
// extractions stay free of cycles.

import { randomUUID } from 'node:crypto';
import { scheduleChatTurn } from './turnScheduler.js';
import { schedulePostTurnTask } from '../../runtime/postTurnTasks.js';
import { join } from 'node:path';
import { getResolvedConfig } from '../../config.js';
import {
  loadState,
  updateStateAtomically,
} from '../../state/stateStore.js';
import { ensureSelectedEntities } from '../../state/stateSelections.js';
import { findProjectById } from '../../state/stateLookups.js';
import { effectiveAgentProfile } from '../../state/agentProfiles.js';
import { refreshChatMemorySummary } from '../../memory/chatThreadContext.js';
import { scanRecentChatsForSkillProposals } from '../skill/proposalScan.js';
import { allAgentIdsFromProfiles } from '../../domain/agent/agentLibrary.js';
import { buildWorkspaceSnapshot } from '../workspace/workspaceSnapshot.js';
import { buildConnectors } from '../connector/connectorRollup.js';
import {
  COMMAND_TEMPLATES,
  commandTemplateDescriptor,
} from '../command/commandTemplates.js';
import { buildSkills } from '../../domain/skill/skillService.js';
import { runChatAgentExecutionGraph } from './chatExecutionRunner.js';
import {
  generateChatTitle,
  formatProviderFailureMessage,
} from './providerErrors.js';
import {
  normalizeAssistantReplyForConversation,
  normalizeMessageBlocks,
} from '../../domain/message/messageBlocks.js';
import { extractArtifacts } from '../../domain/artifact/artifactService.js';
import { summarizeMessagePreview } from '../../state/conversation.js';
import { normalizePromptHistory } from '../../domain/activity/activityLog.js';
import { extractTextUrls } from '../../../shared/agent/media/textUrls.js';
import { linksToFetch, promoteTextUrlsToAttachments } from '../../media/urlDetector.js';
import { hasNewLimits, initialTurnPolicy, narrowTurnPolicy } from '../../../shared/agent/turnAccess.js';
import { continuedRequest } from '../../../shared/agent/retrieval/continuation.js';
import { restrictTurn } from '../../runtime/turnAccess.js';
import { requestAllowsTool } from '../../../shared/agent/retrieval/requestPolicy.js';
import { modelSupportsVision } from '../../media/visionCapability.js';
import { enrichMessageWithMediaContext } from '../../media/index.js';
import { externalizeMessageAttachments, hydrateAttachments, migrateInlineAttachments, applyAttachmentMigration } from '../../media/attachments.js';
import { indexMessage, tagChatScope } from '../../memory/conversationIndex.js';
import { maybeExtractSessionMemory } from '../../memory/sessionMemory.js';
import {
  promoteAndPersistFacts,
  scheduleEmbeddingFillIn,
} from '../../memory/memoryPromotion.js';
import { emitHook } from '../../plugins/hooks.js';
import {
  nowIso,
  normalizeMessageAttachments,
} from '../../shared/helpers.js';

function extractUrlAttachmentsFromText(content = '') {
  return normalizeMessageAttachments(promoteTextUrlsToAttachments(content, []));
}

function isAbortError(error) {
  return Boolean(
    error &&
      typeof error === 'object' &&
      (error.name === 'AbortError' || error.code === 'ABORT_ERR'),
  );
}

// A saved provider error is replayable but is not a successful delivery.
// Keep the raw completion receipt on the message, alongside this transport-neutral result.
export function chatReceipt(assistantMessage) {
  const {outcome} = turnDelivery({assistantMessage,messageSaved:true});
  return { assistantMessage, outcome, messageSaved: true, bootstrap: null };
}

// Capture used entries in the turn before the atomic write queue resolves
// symlinks in its home. The request must keep its original home and ID.
// Keep the original position domain even after narrowing the actual uploads.
// Never interpret a retry's original ordinals against the remaining jobs.
function selectImageInputs(text, attachments, task, order) {
  const images = attachments.filter(a => a.kind === 'image');
  if (!images.length) return;
  const available = images.map(a => a.id);
  order ??= available;
  const unresolved = () => {
    throw Object.assign(new Error('无法唯一确定要使用的原图。请只选择要处理的图片后重新发送。'),
      { code:'IMAGE_SELECTION_UNRESOLVED', statusCode:409 });
  };
  if (!Array.isArray(order) || new Set(available).size !== available.length || !available.every(id => order.includes(id))) unresolved();
  if (task?.retryOf) return { order, ids:available };
  const decision = imageSelection(text, order);
  if (decision.scope === 'unresolved' && imageReferenceScope(text).referencesImage) unresolved();
  if (decision.scope !== 'selected') {
    return order.length !== available.length ? { order, ids:available } : undefined;
  }
  if (decision.ids.some(id => !available.includes(id)) ||
      (task?.mask && decision.ids[0] !== available[0]) ||
      task?.references?.some(ref => !decision.ids.includes(ref.attachmentId))) unresolved();
  return { order, ids:decision.ids };
}

function appendUsedSupplements(chat, userMessage, assistantMessage, {used,requiresReview}) {
  // Written in the same transaction as the terminal reply and run ledger.
  // Even [] distinguishes a committed reply from an in-progress image.
  assistantMessage.metadata.usedSupplementIds = used.map(entry => entry.id);
  assistantMessage.metadata.supplementRequiresReview = requiresReview;
  const question = chat.messages.find(message => message.id === userMessage.id);
  // An outstanding plan is never authority to retry. Publish availability
  // together with the terminal answer, and only for definitive refusals.
  const retry=question?.metadata?.imageRetry;
  if (retry) {
    const jobs=question.metadata.imageJobs;
    retry.available=!!retry.binding && !used.length && !requiresReview &&
      !['IMAGE_PLAN_CHANGED','IMAGE_PERMISSION_REVOKED'].includes(assistantMessage.metadata.completion?.reason) &&
      jobs.some(row=>row.status==='rejected') && jobs.every(row=>['rejected','saved'].includes(row.status));
  }
  if (!used.length) return userMessage;
  if (!question) return userMessage;
  question.content += '\n\n补充：' + used.map(entry => entry.text).join('\n');
  // The next prompt and the UI prefer blocks to content.
  question.blocks = normalizeMessageBlocks([], question.content);
  return question;
}

export function sendChatMessage(options) {
  validateChatRequest(options);
  const context = options.context || createRequestContext({
    requestId: options.requestId || randomUUID(), chatId: options.chatId, signal: options.signal,
  });
  if (!hasPerformanceTrace()) return withPerformanceTrace({
    logPath: context.env.MELO_PERF_LOG === '1' ? join(context.home, 'desktop/logs/performance.jsonl') : null,
    onTiming: row => options.sseEmitter?.('execution_event', { ...requestIdentity(context),
      kind: 'performance', id: `timing:${row.stage}`, name: row.stage, status: row.status,
      metadata: { performance: row }, output: `${row.durationMs} ms` }),
  }, () => sendChatMessage({ ...options, context }));
  return runWithRequestContext(context, () => {
    const configPromise = getResolvedConfig();
    configPromise.catch(() => {});
    return scheduleChatTurn(context, async () => {
      const { record, replay, turnBinding } = await beginChatRun(options, context);
      if (replay) return {
        ...chatReceipt(replay), requestId: record.requestId, runId: record.runId, replayed: true,
      };
      const identity = requestIdentity(context);
      const emit = (event, data) => options.sseEmitter?.(event, { ...identity, ...data });
      const executionRecorder = createExecutionRecorder({ ...context,
        workspacePath: turnBinding.workspace?.workspacePath || chatWorkspacePath(context.home, context.chatId),
      }, options.content, emit);
      try {
        // Capability elevation (2026-10-20): only a live desktop stream can show
        // a capability prompt; remote channels, tasks and the JSON route deny as before.
        const liveSurface=typeof options.sseEmitter === 'function' && !options.background;
        const capabilityScope=withElevationSurface(turnBinding.capabilityScope, liveSurface);
        // Tool and file approvals follow the same rule: without the live stream a
        // prompt can never be answered, so it is refused at once (audit B-3,
        // re-fixed 2026-10-22: the wrapped emitter below hid the missing surface).
        const turnContext=Object.freeze({ ...context, turnBinding:Object.freeze({ ...turnBinding, capabilityScope }), capabilityScope, ...(liveSurface?{}:{permissionSurface:'none'}) });
        const result = await runWithRequestContext(turnContext,()=>executeChatTurn({ ...options, home: context.home, context: turnContext, configPromise, executionRecorder,
          sseEmitter: (event, data) => {
            if (event === 'tool_record') { executionRecorder.recordTool(data.record); return; }
            if (event === 'execution_event') { data = executionMessage(data); executionRecorder.event(data); }
            emit(event, data);
          },
        }));
        return { ...result, requestId: context.requestId, runId: context.runId };
      } catch (error) {
        const stopped = context.signal?.aborted === true;
        // Melo quit under the turn: nobody stopped it, here and on the page.
        const status = !stopped ? 'failed' : context.signal.reason?.code === MELO_CLOSING ? 'interrupted' : 'cancelled';
        // One commit closes the run, task and any saved images. Retry a
        // failed write once so a transient disk error cannot strand the run.
        const partialReply = await interruptChatRun(context, error, stopped).catch(async firstError => {
          try { return await interruptChatRun(context, error, stopped); }
          catch (secondError) { recordFailure('chat:interrupt-run', secondError || firstError); }
        });
        // Design audit D2: the tools this turn already ran are replayed to the
        // next turn as a short text trace (appended to the partial reply when
        // one exists, otherwise a `tool-trace` assistant message). Best
        // effort — the turn's own error is what the caller must see.
        await persistToolTrace(context, { status }).catch(traceError => recordFailure('chat:tool-trace', traceError));
        // Like after a crash, an interrupted run has no result of its own.
        const completion = partialReply?.metadata?.completion ?? (status === 'interrupted' ? undefined : completionResult({ goal: options.content, reply: partialReply?.content || '', terminalReason: status === 'cancelled' ? 'CANCELLED' : error?.code === 'CONTEXT_BUDGET_EXCEEDED' ? error.code : 'REQUEST_FAILED' }));
        await executionRecorder.finish(status, { ...partialReply, metadata: { ...partialReply?.metadata, completion } });
        throw error;
      } finally {
        // Run-scoped capability grants end with the run, whatever its outcome;
        // a capability prompt still open for this run is closed.
        releaseRunGrants(context.runId, { home: context.home });
      }
    });
  });
}

async function executeChatTurn({
  executionRecorder,
  context,
  home,
  configPromise,
  chatId,
  content,
  mode,
  attachments = [],
  imageTask = null,
  teamPlan = null,
  extractedMedia = [],
  signal,
  onDelta,
  onUrgentNotice,
  onReasoningDelta,
  sseEmitter,
  agentId = null,
  background = false,
  preserveSelection = false,
  continuationKey: expectedTarget = null,
  continuationOf = null,
  channelContext = null,
  providerProfile = 'default',
  voiceTurn = false,
}) {
  const [defaultConfig, rawState] = await Promise.all([configPromise, loadState({ home })]);
  const state = ensureSelectedEntities(rawState);
  const chat = state.chats.find(entry => entry.id === chatId);

  if (!chat) {
    throw new Error('Chat not found.');
  }
  // A continuation may have waited behind a different turn. Check both
  // the execution snapshot and the state we are about to persist into.
  function verifyTarget(snapshot, target) {
    if (!expectedTarget) return;
    const effectiveMode = snapshot.settings.selectedChatId === target.id
      ? snapshot.settings.activeMode || target.mode : target.mode;
    // Settings alone cannot distinguish intervening messages in a second
    // window. The exact parent must still be the latest committed reply.
    const parent = target.messages.at(-1);
    const metadata = parent?.metadata;
    const {decision} = turnLifecycle({
      action:'continuation', delivered:turnDelivery({assistantMessage:parent}).delivered,
      saved:parent?.role === 'assistant' && Array.isArray(metadata?.usedSupplementIds),
      current:!!metadata?.turnRequestId && (!continuationOf || metadata.turnRequestId === continuationOf) &&
        mode === effectiveMode && continuationKey(snapshot, target, defaultConfig, context.env) === expectedTarget,
      replayed:false, pending:false, requiresReview:metadata?.supplementRequiresReview,
    });
    if (decision !== 'continue') {
      throw Object.assign(new Error('Conversation context changed.'), {code:'CONTINUATION_CHANGED', statusCode:409});
    }
  }
  verifyTarget(state, chat);
  const config = conversationConfig(defaultConfig, chat.modelSelection);
  if (!channelContext?.channelId) selectedMaterials(state, chat);
  executionRecorder?.setSearchContext?.(chat.messages);

  const hasUploads = attachments?.some(a => a?.kind === 'image');
  let imageOrder;
  if (imageTask?.retryOf) {
    imageOrder = chat.messages.find(m=>m.role==='user' && m.metadata?.runId===imageTask.retryOf)?.metadata?.imageSelection?.order;
    if (teamPlan) throw Object.assign(new Error('请单独重试原图片任务。'),{code:'IMAGE_PLAN_CLOSED'});
    ({content, attachments, imageTask} = restoreImageRetry(chat, imageTask,config));
  }
  const trimmed = content?.trim();
  const effectiveAgentId = allAgentIdsFromProfiles(state.agentProfiles).includes(agentId)
    ? agentId
    : chat.agentId || 'main';
  const activeProject = chat.projectId
    ? findProjectById(state, chat.projectId)
    : null;
  const activeAgentProfile = effectiveAgentProfile(
    state,
    effectiveAgentId,
    activeProject?.id || null,
  );
  // Read what the user asks for while the message is prepared and saved. Resolves
  // at once unless a family of config.interpretation is set to `model`, by the user or by default.
  const reader = () => ({ modes: config.interpretation, env: context.env, ...readingConnection(config, { attachments: attachments || [], env: context.env, agentModel: activeAgentProfile?.model }) });
  const readingDecidesOn = family => turnModes(reader())[family] === 'model';
  const startReading = () => measureStage('intent.interpret', () => readTurn({ text: trimmed, attachments: attachments || [], messages: chat.messages.slice(), signal, ...reader() }));
  // The interpretation can tell that the message is about an earlier picture. Otherwise the picture is found first.
  const stoppedBefore = signal?.aborted === true;
  const early = readingDecidesOn('continuation') ? startReading() : null;
  attachments = await imageFollowUpAttachments({chat, content, attachments, imageTask, home, reading: early});
  const pendingReading = early || startReading();
  // What may be downloaded ahead of the turn depends on the limits in the message.
  const downloads = Boolean(trimmed) && (attachments?.length > 0 || extractTextUrls(trimmed).length > 0) &&
    ['restrictions', 'routing', 'continuation'].some(readingDecidesOn);
  const readBeforeDownload = downloads ? await pendingReading : null;
  // Stopped while it was read: the message is still saved as it was written, and the turn ends after that.
  const stoppedReading = !stoppedBefore && (early || downloads) && signal?.aborted === true;
  const stopUnlessSaving = () => { if (!stoppedReading) signal?.throwIfAborted(); };
  // Resolve inherited constraints before prefetch, not after the attachment
  // has been enriched. Pass exactly the same live view on to the graph.
  const networkPolicy = supplementPolicy(chatId, initialTurnPolicy(readBeforeDownload), context);
  context = Object.freeze({...context,requestToolPolicy:networkPolicy});
  const textDerivedAttachments = trimmed && requestAllowsTool('fetch_url', networkPolicy)
    ? promoteTextUrlsToAttachments(linksToFetch(trimmed, familyReading(readBeforeDownload, 'routing')?.urlsToRead).join('\n'), attachments)
    : [];
  const submittedAttachments = [...(attachments || []), ...textDerivedAttachments];
  let normalizedAttachments = normalizeMessageAttachments(submittedAttachments);
  // Positions, reference roles and per-photo jobs refer to the complete
  // submitted image set. Filtering or capping it would silently rebind them.
  const isImage = item => item?.kind === 'image';
  if (submittedAttachments.filter(isImage).length !== normalizedAttachments.filter(isImage).length) {
    throw Object.assign(new Error('图片未完整载入，请检查附件并分批重新发送。'), {
      code:'IMAGE_INPUTS_INCOMPLETE', statusCode:400,
    });
  }
  if (!hasUploads && !imageTask?.retryOf && normalizedAttachments.some(isImage)) {
    const previous = chat.messages.slice(-4).findLast(m=>m.role==='user' && m.attachments?.some(isImage));
    const ids = previous?.attachments?.filter(isImage).map(a=>a.id);
    const received = normalizedAttachments.filter(isImage);
    if (ids?.length === received.length && received.every((a,i)=>a.id === ids[i]))
      imageOrder = previous.metadata?.imageSelection?.order;
  }
  const selection = selectImageInputs(trimmed || '', normalizedAttachments, imageTask, imageOrder);
  if (selection) {
    normalizedAttachments = normalizedAttachments.filter(a => !isImage(a) || selection.ids.includes(a.id));
    // A supplied extraction may include excluded originals. Rebuild it from
    // the authorized projection before any provider receives the message.
    extractedMedia = [];
  }
  checkMaskSource(imageTask,normalizedAttachments);
  if (!trimmed && !normalizedAttachments.length) {
    throw new Error('Message cannot be empty.');
  }

  const shouldUseBackgroundWorkspace = background && Boolean(channelContext?.channelId);
  const workspace = shouldUseBackgroundWorkspace
    ? {
        rootPath: null,
        exists: false,
        entries: [],
        filePaths: [],
        fileCount: 0,
        selectedFilePath: null,
        selectedFile: null,
        commandTemplates: COMMAND_TEMPLATES.map(commandTemplateDescriptor),
        commandRuns: [],
      }
    : await buildWorkspaceSnapshot(state, activeProject,{chat,home:context.home,purpose:'turn'});
  const languageChoices = {agentLanguage: activeAgentProfile.replyLanguage, channelLanguage: channelContext?.language || activeAgentProfile.channels?.[channelContext?.channelId]?.language, interfaceLanguage: context.interfaceLanguage || state.settings.localPreferences?.interfaceLanguage};
  config.replyLanguage = replyLocale(chat, trimmed, languageChoices);
  const connectors = buildConnectors(state.settings.enabledConnectorIds, config, workspace, state, activeProject);
  const skills = buildSkills(state.settings.enabledSkillIds, state.settings.customSkills);

  chat.mode = mode || chat.mode || state.settings.activeMode;
  chat.agentId = effectiveAgentId;
  const userMessage = {
    id: randomUUID(),
    role: 'user',
    metadata: { ...requestIdentity(context), ...(imageTask ? {imageTask} : {}), ...(selection ? {imageSelection:selection} : {}) },
    content: trimmed || '',
    blocks: normalizeMessageBlocks([], trimmed || ''),
    attachments: normalizedAttachments,
    // Pre-populate extractedMedia (e.g. from on-device speech recognition) to skip
    // Whisper transcription. enrichMessageWithMediaContext short-circuits when it
    // finds an already-populated extractedMedia array.
    extractedMedia: Array.isArray(extractedMedia) && extractedMedia.length ? extractedMedia : [],
    createdAt: nowIso(),
    senderId: channelContext?.senderId || null,
    senderName: channelContext?.senderName || null,
    senderUsername: channelContext?.senderUsername || null,
  };
  stopUnlessSaving();
  chat.messages.push(userMessage);
  chat.updatedAt = nowIso();
  const visualConnection=userMessage.attachments.some(a=>a.kind==='image') ? visionConnection(config,{model:turnModel(config,context.env,activeAgentProfile?.model)}) : config;
  const visualTest=connectionForModel(visualConnection).visionTest;
  // Re-sent file-backed attachments (image retry, API clients echoing a stored
  // URL) are read back inline so extraction sees the bytes; externalization
  // below maps them onto the same file again.
  userMessage.attachments = await hydrateAttachments(userMessage.attachments, { home });
  if (!stoppedReading) await enrichMessageWithMediaContext(userMessage, {
    config,
    get allowRemoteExtraction() { return requestAllowsTool('remote_media', networkPolicy); },
    remoteMediaSignal: remoteMediaSignal(chatId, context),
    modelSupportsVision: modelSupportsVision(
      visualConnection.model, visualTest, connectionForModel(visualConnection),
    ) !== false,
  });
  // Attachment externalization (design §2.3): large inline data URLs move to
  // <home>/desktop/attachments and the stored message keeps a small
  // /api/media/attachments URL. Runs after media extraction, which still
  // reads the inline bytes. Older inline attachments in this chat migrate
  // once (chat.attachmentsExternalized) and the patches are replayed onto
  // the freshly loaded chat inside the atomic write below.
  const externalizedUserMessage = await externalizeMessageAttachments(userMessage, { home });
  userMessage.attachments = externalizedUserMessage.attachments;
  userMessage.extractedMedia = externalizedUserMessage.extractedMedia;
  const attachmentMigration = await migrateInlineAttachments(chat, { home });
  refreshChatMemorySummary(chat);
  if (trimmed && !background) {
    state.settings.promptHistory = normalizePromptHistory([
      {
        id: randomUUID(),
        content: trimmed,
        createdAt: userMessage.createdAt,
        chatId: chat.id,
        messageId: userMessage.id,
      },
      ...(state.settings.promptHistory || []),
    ]);
  }
  if (!chat.title || chat.title === 'New chat') {
    chat.title = generateChatTitle(trimmed || summarizeMessagePreview(userMessage));
  }
  // Automatic continuations are ordinary desktop requests, but never
  // navigate either the transient state or the persisted workspace.
  if (!background && !preserveSelection) {
    state.settings.selectedChatId = chat.id;
    state.settings.activeMode = chat.mode;
    state.settings.activeView = 'chat';
  }
  // Persist the user-message append through updateStateAtomically so we
  // merge against the freshest state rather than clobbering whatever
  // other calls wrote between our loadState at the top of this function
  // and now. Mirrors the assistant-reply persistence below.
  await updateStateAtomically(s => {
    const latestState = ensureSelectedEntities(s);
    const latestChat = latestState.chats.find(entry => entry.id === chat.id);
    if (!latestChat) throw new Error('Chat not found before persisting user message.');
    requireOpenTurn(latestState, context);
    verifyTarget(latestState, latestChat);
    stopUnlessSaving();
    {
      latestChat.messages.push(userMessage);
      applyAttachmentMigration(latestChat, attachmentMigration);
      latestChat.updatedAt = chat.updatedAt;
      if (!latestChat.title || latestChat.title === 'New chat') latestChat.title = chat.title;
      latestChat.agentId = chat.agentId;
      latestChat.mode = chat.mode;
      refreshChatMemorySummary(latestChat);
      Object.assign(chat, latestChat);
    }
    if (trimmed && !background) {
      latestState.settings.promptHistory = normalizePromptHistory([
        state.settings.promptHistory[0], ...(latestState.settings.promptHistory || []),
      ]);
    }
    if (!background && !preserveSelection) {
      latestState.settings.selectedChatId = chat.id;
      latestState.settings.activeMode = chat.mode;
      latestState.settings.activeView = 'chat';
    }
    return latestState;
  }, { home });

  // The message is saved, so stopping here loses nothing.
  const reading = await pendingReading;
  signal?.throwIfAborted();
  // The same live policy, narrowed by the limits the interpretation found.
  const readPolicy = initialTurnPolicy(reading);
  context = Object.freeze({ ...context, interpretation: reading,
    ...(hasNewLimits(networkPolicy, readPolicy) ? { requestToolPolicy: restrictTurn(networkPolicy, narrowTurnPolicy(networkPolicy, readPolicy)) } : {}) });
  if (familyReading(reading, 'continuation') && continuedRequest(trimmed, chat.messages, reading)) await persistResumedTask(context, userMessage.id, chat);
  config.replyLanguage = replyLocale(chat, trimmed, { ...languageChoices, readLanguage: familyReading(reading, 'intent')?.replyLanguage });

  // Plugin hook: chat:message:before
  await emitHook('chat:message:before', { chat, message: userMessage, config });
  signal?.throwIfAborted();

  const pendingAnswer = context.unattended ? null : await readPendingWork(home, chat, userMessage.id);
  let normalizedReply;
  let partialImageMessage;
  try {
    const graphResult = await runWithRequestContext(Object.freeze({ ...context, replyLocale: config.replyLanguage }), () => runChatAgentExecutionGraph({
      config,
      home,
      context: { ...context, config, workspacePath: workspace.rootPath },
      state,
      chat,
      workspace,
      connectors,
      skills,
      latestUserMessage: trimmed,
      imageTask,
      teamPlan,
      onImageTaskResolved: (task, slots, inputs, model) => persistResolvedImageTask(context,task,slots,config,inputs,model),
      onImageProgress: async progress => {
        partialImageMessage = await persistImageProgress(context, progress, {id:effectiveAgentId,name:activeAgentProfile.name});
      },
      agentId: effectiveAgentId,
      background,
      channelContext,
      signal,
      onDelta,
      onUrgentNotice,
      onReasoningDelta,
      sseEmitter,
      providerProfile,
      voiceTurn: voiceTurn === true,
      pendingAnswer,
      // Only the turn lifecycle reads grants. Expose just the current ids
      // for the local pending-question binding, never the ledger or tokens.
      workGrants: () => activeGrantsFor(effectiveAgentId,
        { chatId, projectId: chat.projectId, runId: context.runId }, Date.now(), { home }).map(grant => grant.id),
    }));
    signal?.throwIfAborted();
    normalizedReply = graphResult.normalizedReply;
  } catch (error) {
    if (signal?.aborted || isAbortError(error) || partialImageMessage) {
      throw error;
    }
    const normalizedFailureReply = normalizeAssistantReplyForConversation(
      formatProviderFailureMessage(error),
      {
        channelKind: background && channelContext?.channelId ? 'remote' : 'desktop',
      },
    );
    const assistantMessage = {
      id: randomUUID(),
      role: 'assistant',
      metadata: { ...requestIdentity(context), agent:{id:activeAgentProfile.id, name:activeAgentProfile.name}, executionError: error.code || error.name || 'PROVIDER_ERROR',
        completion: completionResult({ goal: trimmed, terminalReason: 'REQUEST_FAILED', locale: config.replyLanguage }) },
      content: normalizedFailureReply.content,
      blocks: normalizedFailureReply.blocks,
      attachments: [],
      createdAt: nowIso(),
    };
    // Design audit D2: the failure text itself is filtered out of future
    // prompts (contextFilters), so the tools this turn already ran travel as
    // a separate plain-text `tool-trace` message written in the same commit.
    const failureTrace = await readToolTrace(context, { status: 'failed' }).catch(() => null);
    const traceMessage = failureTrace ? buildToolTraceMessage(context, failureTrace, { status: 'failed', agent: { id: activeAgentProfile.id, name: activeAgentProfile.name } }) : null;
    // Persist the failure reply inside the atomic queue so concurrent
    // writes (other chats, poller, UI edits) can't undo the append. We
    // re-find the chat inside the mutator to avoid writing based on a
    // snapshot that's already stale by the time the queue gets to us.
    const supplements = sealSupplements(chat.id, context);
    let latestChat = null, savedQuestion;
    await updateStateAtomically(s => {
      const latestState = ensureSelectedEntities(s);
      latestChat = latestState.chats.find(entry => entry.id === chat.id);
      if (!latestChat) {
        throw new Error('Chat not found after provider failure.');
      }
      signal?.throwIfAborted();
      if (traceMessage) latestChat.messages.push(traceMessage);
      latestChat.messages.push(assistantMessage);
      savedQuestion = appendUsedSupplements(latestChat, userMessage, assistantMessage, supplements);
      completeChatRun(latestState, context, assistantMessage);
      latestChat.updatedAt = nowIso();
      refreshChatMemorySummary(latestChat);
      if (activeProject?.id) {
        const latestProject = latestState.projects.find(project => project.id === activeProject.id);
        if (latestProject) {
          latestProject.updatedAt = nowIso();
        }
      }
      // The send selected this chat when it started; finishing leaves where
      // the user went meanwhile alone (2026-11-08: a finished reply pulled
      // an open settings page back to the chat).
      return latestState;
    }, { home });

    await executionRecorder?.finish('failed', assistantMessage);

    // Index new messages (fire and forget)
    try {
      tagChatScope(latestChat.id, { audience: latestChat.source || 'desktop', projectId: latestChat.projectId || '' });
      indexMessage(latestChat.id, latestChat.title, savedQuestion, { audience: latestChat.source || 'desktop', projectId: latestChat.projectId || '' });
      indexMessage(latestChat.id, latestChat.title, assistantMessage, { audience: latestChat.source || 'desktop', projectId: latestChat.projectId || '' });
    } catch {}

    return chatReceipt(assistantMessage);
  }

  executionRecorder?.event({ kind: 'pipeline', id: 'reply:save', messageId: 'stage.save', status: 'running', outputMessageId: 'output.saving' });
  const assistantMessage = {
    id: partialImageMessage?.id || randomUUID(),
    role: 'assistant',
    content: normalizedReply.content,
    blocks: normalizedReply.blocks,
    attachments: extractUrlAttachmentsFromText(normalizedReply.content),
    createdAt: nowIso(),
    // Demon viz-spec — parsed earlier by extractVizSpec in the graph's
    // terminal node. `null` means no visualization was emitted (either the
    // toggle was off, the channel is remote, or the model chose not to
    // emit one for this answer). The desktop renderer keys off this field.
    ...(normalizedReply.viz ? { viz: normalizedReply.viz } : {}),
    // NotebookLM-style source citations. Each entry has { id, src,
    // startLine, endLine, quote } and correlates with a `<cite data-cite-id>`
    // tag embedded in the message text, which the desktop UI turns into an
    // inline pill that opens a side viewer at the cited file span.
    ...(Array.isArray(normalizedReply.citations) && normalizedReply.citations.length
      ? { citations: normalizedReply.citations }
      : {}),
    // G-1d slice 2 (2026-05-12): tool execution metadata (toolCallId, toolName,
    // ok, optional evidenceTrail) accumulated by chatExecutionRunner across
    // tool-loop iterations.  Persisted on the assistantMessage so chat
    // history can show the fallback trail past the 1.8s active-chip window.
    // Conditional spread — pure-text replies (no tools fired) produce no
    // `toolResults` key on the message.
    ...(Array.isArray(normalizedReply.toolResults) && normalizedReply.toolResults.length
      ? { toolResults: normalizedReply.toolResults }
      : {}),
    // What the user can tap below this message while it is the last one (shared/agent/choices.js).
    ...(normalizedReply.choices ? { choices: normalizedReply.choices } : {}),
    ...{ metadata: {
          ...requestIdentity(context),
          memoryUsage: normalizedReply.memoryUsage || [],
          completion: normalizedReply.completion || completionResult({ goal: trimmed, terminalReason: 'MISSING_COMPLETION', locale: config.replyLanguage }),
          ...(partialImageMessage ? {imageDelivery:{...partialImageMessage.metadata.imageDelivery,status:normalizedReply.completion?.outcome || 'interrupted'}} : {}),
          agent: {id:effectiveAgentId, name:activeAgentProfile.name},
          ...(normalizedReply.team ? {team:normalizedReply.team} : {}),
          ...(normalizedReply.usage ? {usage:normalizedReply.usage} : {}),
          ...(normalizedReply.modelResponses?.length ? { modelResponses: normalizedReply.modelResponses } : {}),
          ...(normalizedReply.canonicalReply ? { canonicalReply: normalizedReply.canonicalReply } : {}),
          // Protocol-neutral tool chain (design audit E1): bounded IR of this
          // reply's tool turns; rendered back into any protocol by messageBuilder.
          ...(normalizedReply.toolChain ? { toolChain: normalizedReply.toolChain } : {}),
        } },
  };
  // Before the question itself: a question whose work is missing would start over. Without the file it still can be answered.
  if (normalizedReply.work) await savePendingWork(home, chat.id, { ...normalizedReply.work, messageId: assistantMessage.id }).catch(error => console.warn(`[question.work] ${error.message}`));
  // Design audit D2 (optional): MELO_TOOL_TRACE_ALWAYS=1 also replays the
  // tool trace of successful turns that ran at least one tool.
  const successTrace = captureBehavior(config, context.env).MELO_TOOL_TRACE_ALWAYS === '1' && Array.isArray(normalizedReply.toolResults) && normalizedReply.toolResults.length
    ? await readToolTrace(context, { status: 'completed' }).catch(() => null) : null;
  const successTraceMessage = successTrace ? buildToolTraceMessage(context, successTrace, { status: 'completed', agent: { id: effectiveAgentId, name: activeAgentProfile.name } }) : null;
  // Persist the assistant reply inside the atomic queue so we always merge
  // against the freshest chat (no lost updates from concurrent message
  // writes or artifact pushes). `latestChat` captures the in-queue chat
  // reference so the post-save indexing below sees the same record we
  // just wrote.
  const supplements = sealSupplements(chat.id, context);
  let latestChat = null;
  await updateStateAtomically(s => {
    const latestState = ensureSelectedEntities(s);
    latestChat = latestState.chats.find(entry => entry.id === chat.id);
    if (!latestChat) {
      throw new Error('Chat not found before persisting assistant reply.');
    }
    signal?.throwIfAborted();
    const existingIndex = latestChat.messages.findIndex(m => m.id === assistantMessage.id);
    if (successTraceMessage && !latestChat.messages.some(m => m.id === successTraceMessage.id)) {
      if (existingIndex >= 0) latestChat.messages.splice(existingIndex, 0, successTraceMessage);
      else latestChat.messages.push(successTraceMessage);
    }
    const replyIndex = latestChat.messages.findIndex(m => m.id === assistantMessage.id);
    if (replyIndex >= 0) latestChat.messages[replyIndex] = assistantMessage;
    else latestChat.messages.push(assistantMessage);
    appendUsedSupplements(latestChat, userMessage, assistantMessage, supplements);
    completeChatRun(latestState, context, assistantMessage);
    latestChat.updatedAt = nowIso();
    refreshChatMemorySummary(latestChat);

    const artifacts = extractArtifacts(normalizedReply.content, latestChat);
    if (artifacts.length) {
      latestState.artifacts.unshift(...artifacts);
    }

    if (activeProject?.id) {
      const latestProject = latestState.projects.find(project => project.id === activeProject.id);
      if (latestProject) {
        latestProject.updatedAt = nowIso();
      }
    }

    // The send selected this chat when it started; finishing leaves where the
    // user went meanwhile alone (2026-11-08: a finished reply pulled an open
    // settings page or another chat back to this one).
    return latestState;
  }, { home });

  // An answer was delivered, so the work before the last question has been used. A failed turn keeps it for the next try.
  if (!normalizedReply.work && !['failed', 'cancelled', 'interrupted'].includes(chatReceipt(assistantMessage).outcome)) {
    await clearPendingWork(home, chat.id).catch(error => console.warn(`[question.work] ${error.message}`));
    if (pendingAnswer && home) await getScheduledTasks(home)?.answered(chat.id).catch(error => console.warn(`[question.task] ${error.message}`));
  }
  executionRecorder?.event({ kind: 'pipeline', id: 'reply:save', status: 'completed', outputMessageId: 'output.saved' });
  await executionRecorder?.finish(chatReceipt(assistantMessage).outcome === 'failed' ? 'failed' : 'completed', assistantMessage);

  // Conversation history indexing (fire and forget — never blocks the response)
  try {
    tagChatScope(latestChat.id, { audience: latestChat.source || 'desktop', projectId: latestChat.projectId || '' });
    // The stored question (with any mid-turn supplement) is what gets
    // indexed; conversationIndex re-indexes a message whose text changed
    // (audit L19).
    indexMessage(latestChat.id, latestChat.title, latestChat.messages.find(m => m.id === userMessage.id) || userMessage, { audience: latestChat.source || 'desktop', projectId: latestChat.projectId || '' });
    indexMessage(latestChat.id, latestChat.title, assistantMessage, { audience: latestChat.source || 'desktop', projectId: latestChat.projectId || '' });
  } catch {}

  // Snapshot sync writes new message/media/frame rows without embeddings.
  // Kick the bounded fill-in worker after every completed chat turn so
  // semantic recall catches up even when session-memory extraction does not
  // happen on this particular turn.
  schedulePostTurnTask(home, () => scheduleEmbeddingFillIn(config), { label: 'embedding-fill-in' });

  // These requests come after the turn and outside its budget. A run without the
  // user has a fixed allowance, so it makes none of them.
  const spendAfterTurn = (work, options) => { if (!context.unattended) schedulePostTurnTask(home, work, options); };

  // Background pre-compaction (design audit L4): summarise the oldest chunk
  // once pending history passes 70% of the window, so the next turn does not
  // stall on a synchronous summarising request.
  spendAfterTurn(() => precompactIfNeeded(latestChat, { config, home, historyWindowTokens: normalizedReply.promptDiagnostics?.historyWindowTokens || 0 }), { label: 'precompact' });

  // Session memory extraction (async, non-blocking — fire and forget).
  // Runs after saveState so it doesn't slow down the response. Previously
  // gated on !background, which meant remote channels (Telegram/Discord)
  // never built up a sessionMemory layer — long-running bots had to rely
  // purely on vector recall. Now runs for every channel; the extraction
  // itself is a best-effort LLM call that never throws to the caller.
  spendAfterTurn(() => maybeExtractSessionMemory(latestChat, { config }).then(async extracted => {
    if (extracted) {
      // Persist the updated session memory through updateStateAtomically so
      // we don't race with concurrent writes from the chat flow (new
      // messages, artifacts, etc.). The previous load-modify-save cycle
      // was detached from the write queue and could roll back a newer
      // message append. We copy only the three memory fields onto the
      // latest persisted chat rather than overwriting the chat wholesale.
      const applied = await persistSessionMemorySnapshot(latestChat, { home }).catch(() => false);
      if (!applied) return;

      // Promote new session facts to cross-session long-term memory
      const agentId = latestChat.agentId || 'main';
      await promoteAndPersistFacts(latestChat, agentId, config).catch(() => {});

      // Background: fill in any missing embeddings
      await scheduleEmbeddingFillIn(config).catch(() => {});
    }
  }), { label: 'session-memory' });

  // Phase 3.4.1 — opportunistic skill-proposal scan. Fire-and-forget so it
  // never blocks the response; dedupes naturally via the store's seedId
  // check, so repeated turns in the same chat don't spam proposals.
  if (!background) {
    schedulePostTurnTask(home, () => scanRecentChatsForSkillProposals(), { label: 'skill-proposals' });
  }

  // Plugin hook: chat:message:after
  await emitHook('chat:message:after', {
    chat: latestChat,
    userMessage,
    assistantMessage,
    config,
  });

  return chatReceipt(assistantMessage);
}
