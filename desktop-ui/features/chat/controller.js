import { turnLifecycle } from '../../../shared/agent/turnLifecycle.js';
import { dismissReadingPreviews } from '../../readingDetails.js';
import { currentLanguage } from '../../i18n.js';
import { AGENT_LOOP_CONTRACT } from '../../../shared/agent/loopContract.js';
import { requestText } from '../../feedback.js';
// Chat feature controller (architecture plan P2c, 2026-10-19): the composer
// (draft, prompt history, slash palette, attachments and drag-and-drop, voice
// input), the send pipeline (optimistic user message, /api/chat/send/stream
// with its SSE events, supplements while a reply runs, stop / abort, retry
// identity, reply delivery to TTS), chat creation, the chat-side Agent
// picker, thread navigation and viewport (auto-follow, scroll signature,
// "加载更早", jump-to-latest), message actions and the chat files panel.
// Moved out of desktop-ui/app.js byte-for-byte first (P2c 1/6, 2/6); since
// then the bodies keep their state in ./state.js, read page data through
// getBootstrap() and the other context accessors, and send requests through
// ./api.js (./context.js). app.js's render() keeps its full re-render and its
// generic protections and calls the hooks below at the positions the chat
// code used to have. See features/README.md.
import { t } from '../../i18n.js';
import { expandThreadWindow } from './threadWindow.js';
import { videoExtraction, videoKnowledgeNote } from '../../videoKnowledge.js';
import { attachmentLimit, makeTransferCopy, uploadVideoFile, MB } from './transferCopy.js';
import { supplementReceipt, settleSupplements, matchesRetry, isLiteralRecovery } from './turnDelivery.js';
import { currentOwner, draftDestination, selectEditor, editorFor, forgetChatDraft, returnFailedDraft, recoverDraft, heldImageTasks, reconcileNotes, invalidateImageRetry, retireAttachmentReads, beginAttachmentRead, commandReceipt } from './drafts.js';
import { consumeImageTask, imageTaskForSend, peekImageTask, resetImageDrafts, validateImageDraft } from '../../imageControls.js';
import { connectionAppearance, syncConversationPortrait } from './conversationPortrait.js';
import { chatReasoning } from './reasoningLevel.js';
import { createTurnPresentation, deliveryPhase } from './turnPresentation.js';
import { createTurnReceiver, viewingChat } from './turnReceiver.js';
import { createVoiceInput, voiceInputActive } from '../../voiceInput.js';
import { createDirectVoiceCall, voiceCallActive, VOICE_CALL_ENDPOINTS } from '../../voiceCall.js';
import { placePopover } from '../../popoverPlacement.js';
import { isRenderableViz } from '../../viz/vizRenderer.js';
import { conversationAgents } from '../../modelPresentation.js';
import { collectTeamPlan } from '../../teamPanel.js';
import { streamApi, joinRun } from './api.js';
import { bindChatContext, chatApi, getBootstrap, setBootstrap, render, bgRender, notify, applyBootstrap, applyBootstrapPreservingDrafts, refreshBootstrap, activeChat, isOverview, leaveOverview, newChatSelection, setNewChatReasoning, selectNewChatAgent, activeChatAgentProfile, allChatAgentProfiles, closeModelPicker, toolPermissions, setToolPermissions, commandPaletteOpen, voiceLanguage, handleComposerCommand, handleSpeakMessage, handleDeleteChat, stopCurrentTts, _isTtsActive, _streamTtsStart, _streamTtsPushChunk, setStreamTtsBuffer, _streamTtsOnToolCall, _streamTtsReset, _streamTtsFlush, notifyLocalCompletion, shouldSendOnEnter, promoteTextUrlsToAttachments, receiveExecutionScene, cancelLiveScene, captureThreadAnchor, restoreThreadAnchor, truncate } from './context.js';
import { slashPaletteMatches, replyRunsElsewhere, runCanBeLeft, VOICE_CALL_ENDPOINT_KEY } from './composerSelectors.js';
import { draftWithOption } from '../../../shared/agent/choices.js';
import { openChoices } from './messageChoices.js';
export { slashPaletteMatches, replyRunsElsewhere, voiceCallEndpoint, isPdfAttachment, attachmentIcon, attachmentLabel } from './composerSelectors.js';
import { chatState, resetChatState } from './state.js';

// Binds the narrow context and starts from fresh feature state. app.js calls
// this once at startup (through ./index.js); tests call it per case.
let renderStreamingFast, patchLiveRunSteps;
export function installChatController(context, view) {
  ({ renderStreamingFast, patchLiveRunSteps } = view);
  bindChatContext(context);
  resetChatState();
  resetImageDrafts(heldImageTasks, invalidateImageRetry);
}

function isAbortError(error) {
  return Boolean(
    error &&
      typeof error === 'object' &&
      (error.name === 'AbortError' || error.code === 'ABORT_ERR'),
  );
}

function cloneBootstrapState(bootstrap) {
  if (!bootstrap) {
    return null;
  }

  if (typeof structuredClone === 'function') {
    return structuredClone(bootstrap);
  }

  return JSON.parse(JSON.stringify(bootstrap));
}

function optimisticMessagePreview(message) {
  const content = String(message?.content || '').trim();
  if (content) {
    return content.slice(0, 140);
  }

  const attachments = Array.isArray(message?.attachments) ? message.attachments : [];
  if (attachments.length) {
    const attachmentKinds = [...new Set(attachments.map(attachment => attachment.kind).filter(Boolean))];
    return `${t('{count} 个附件', { count: attachments.length })}${
      attachmentKinds.length ? ` · ${attachmentKinds.join(', ')}` : ''
    }`;
  }

  return t('还没有消息。');
}

function optimisticChatTitle(message) {
  const content = String(message?.content || '').trim();
  if (!content) {
    return 'New chat';
  }

  const normalized = content
    .replace(/\s+/g, ' ')
    .replace(/[?!.。！？]+$/u, '')
    .trim();

  return truncate(normalized, 48) || 'New chat';
}

function resetStreamingAssistant() {
  chatState.streamingChatId = null;
  chatState.streamingAssistantText = '';
}

function prepareThreadNavigation({ highlightedMessageId = null, autoFollow = true } = {}) {
  chatState.highlightedMessageId = highlightedMessageId;
  chatState.lastThreadScrollSignature = '';
  chatState.lastThreadChatId = null;
  chatState.threadAutoFollow = autoFollow;
}

function applyOptimisticUserMessage({ chatId, content, attachments }) {
  const bootstrap = getBootstrap();
  if (!bootstrap) {
    return null;
  }

  const optimisticMessage = {
    id: `optimistic-user-${Date.now()}`,
    role: 'user',
    content,
    attachments,
    createdAt: new Date().toISOString(),
  };

  const chats = Array.isArray(bootstrap.chats) ? [...bootstrap.chats] : [];
  const chatIndex = chats.findIndex(chat => chat.id === chatId);
  const activeChatMatches = bootstrap.activeChat?.id === chatId;
  const baseChat =
    (activeChatMatches ? bootstrap.activeChat : null) ||
    (chatIndex >= 0 ? chats[chatIndex] : null);

  if (!baseChat) {
    return null;
  }

  const nextChat = {
    ...baseChat,
    continuationKey:chats[chatIndex]?.continuationKey,
    messages: [...(Array.isArray(baseChat.messages) ? baseChat.messages : []), optimisticMessage],
    updatedAt: optimisticMessage.createdAt,
  };

  if (!String(nextChat.title || '').trim() || nextChat.title === 'New chat') {
    nextChat.title = optimisticChatTitle(optimisticMessage);
  }

  const nextChats =
    chatIndex >= 0
      ? [nextChat, ...chats.filter(chat => chat.id !== chatId)]
      : [nextChat, ...chats];

  const nextSummary = {
    id: nextChat.id,
    title: nextChat.title,
    projectId: nextChat.projectId || null,
    mode: nextChat.mode,
    locked: Boolean(nextChat.locked),
    updatedAt: nextChat.updatedAt,
    updatedLabel: 'Just now',
    preview: optimisticMessagePreview(optimisticMessage),
    messageCount: nextChat.messages.length,
  };

  const recents = Array.isArray(bootstrap.recents) ? bootstrap.recents : [];
  const nextRecents = [nextSummary, ...recents.filter(chat => chat.id !== chatId)].slice(0, 10);

  setBootstrap({
    ...bootstrap,
    activeChat: nextChat,
    chats: nextChats,
    recents: nextRecents,
    settings: {
      ...bootstrap.settings,
      selectedChatId: chatId,
      activeView: 'chat',
    },
  });

  return optimisticMessage.id;
}

// Phase 3.3.3 — the composer value qualifies for the slash palette when it
// starts with "/" followed by at most 40 chars of id-safe text and no
// whitespace. Returns the query (the text after the slash) or null.
function parseSlashQuery(composerValue) {
  if (typeof composerValue !== 'string') return null;
  const match = composerValue.match(/^\/([a-z0-9_-]{0,40})$/i);
  return match ? match[1].toLowerCase() : null;
}

function voiceBridgeSupported() {
  return Boolean(globalThis.webkit?.messageHandlers?.meloVoice);
}

function appendComposerText(text = '') {
  const normalized = String(text).trim();
  if (!normalized) {
    return;
  }

  const current = chatState.composer.trim();
  chatState.composer = current ? `${current}\n${normalized}` : normalized;
}

function promptHistoryEntries() {
  return (getBootstrap()?.settings?.promptHistory || [])
    .map(entry => String(entry?.content || '').trim())
    .filter(Boolean);
}

function resetComposerHistoryNavigation() {
  chatState.composerHistoryIndex = -1;
  chatState.composerHistoryDraft = '';
}

function navigateComposerHistory(direction = 'older') {
  const entries = promptHistoryEntries();
  if (!entries.length) {
    return false;
  }

  if (chatState.composerHistoryIndex < 0) {
    chatState.composerHistoryDraft = chatState.composer;
  }

  if (direction === 'older') {
    chatState.composerHistoryIndex = Math.min(
      entries.length - 1,
      chatState.composerHistoryIndex + 1,
    );
  } else if (chatState.composerHistoryIndex <= 0) {
    chatState.composerHistoryIndex = -1;
    chatState.composer = chatState.composerHistoryDraft;
    chatState.composerHistoryDraft = '';
    render();
    focusComposerSoon();
    return true;
  } else {
    chatState.composerHistoryIndex -= 1;
  }

  if (chatState.composerHistoryIndex >= 0) {
    chatState.composer = entries[chatState.composerHistoryIndex] || '';
  }

  render();
  focusComposerSoon();
  return true;
}

/** The offered answer a button stands for, as the conversation is now. */
function shownChoice(trigger) {
  const chat = isOverview() ? null : activeChat(), open = openChoices(chat, getBootstrap().settings?.localPreferences);
  const options = open?.messageId === trigger.dataset.messageId ? open.choices.options : [];
  return { chat, options, option: options[Number(trigger.dataset.choice)] };
}

function focusComposerSoon() {
  window.requestAnimationFrame(() => {
    const composer = document.querySelector('#composer');
    if (!(composer instanceof HTMLTextAreaElement)) {
      return;
    }
    composer.focus();
    composer.selectionStart = composer.selectionEnd = composer.value.length;
  });
}

let composerResizeObserver;
let observedComposer;
let observedComposerWidth = 0;

function syncComposerTextareaHeight() {
  const composer = document.querySelector('#composer');
  if (composer !== observedComposer) {
    composerResizeObserver?.disconnect();
    observedComposer = composer;
    observedComposerWidth = composer?.clientWidth || 0;
    if (composer && typeof ResizeObserver !== 'undefined') {
      composerResizeObserver ||= new ResizeObserver(entries => {
        if (entries[0]?.target !== observedComposer) return;
        const width = observedComposer.clientWidth;
        if (width === observedComposerWidth) return;
        observedComposerWidth = width;
        syncComposerTextareaHeight();
      });
      composerResizeObserver.observe(composer);
    }
  }
  if (!(composer instanceof HTMLTextAreaElement)) {
    return;
  }

  const computedStyle = window.getComputedStyle(composer);
  const minHeight = Number.parseFloat(computedStyle.minHeight) || 40;
  const maxHeight = Number.parseFloat(computedStyle.maxHeight) || 58;
  const scrollTop = composer.scrollTop;

  composer.style.height = 'auto';
  const contentHeight = composer.scrollHeight;
  const nextHeight = Math.min(maxHeight, Math.max(minHeight, contentHeight));
  composer.style.height = `${nextHeight}px`;
  composer.style.overflowY = contentHeight > maxHeight + 1 ? 'auto' : 'hidden';
  composer.scrollTop = scrollTop;
}

function setVoiceState(patch = {}) {
  chatState.voice = {
    ...chatState.voice,
    ...patch,
    supported: patch.supported ?? (voiceBridgeSupported() || chatState.voice.supported),
  };
}

function isPdfFile(file) {
  return String(file?.type || '').toLowerCase().includes('pdf') || /\.pdf$/i.test(file?.name || '');
}

function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '';
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${bytes} B`;
}

function detectAttachmentKindFromFile(file) {
  if (file.type.startsWith('image/')) return 'image';
  if (file.type.startsWith('video/')) return 'video';
  if (file.type.startsWith('audio/')) return 'audio';
  if (isPdfFile(file)) return 'link';
  return null;
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error(t('无法读取 {name}。', { name: file.name })));
    reader.readAsDataURL(file);
  });
}

function attachmentTarget(form = document.querySelector('form[data-form="composer"]')) {
  const owner = currentOwner(), epoch = chatState.editorEpoch;
  if (!form || !editorMatches(owner, epoch, form)) {
    notify({level:'error',text:t('对话已切换。请核对草稿后再发送。')});
    return null;
  }
  return {
    current: () => editorMatches(owner, epoch),
    owner, destination: draftDestination(owner, {attachment:true}),
  };
}

async function queueComposerFiles(fileList, targetDraft = attachmentTarget()) {
  const files = Array.from(fileList || []);
  if (!files.length || !targetDraft) return;
  if (!targetDraft.current() || !targetDraft.destination()) {
    notify({level:'error',text:t('对话已切换。请核对草稿后再发送。')});
    return;
  }
  const finish = beginAttachmentRead(targetDraft.owner);
  try {
    await appendComposerFiles(files, targetDraft);
  } finally {
    finish();
    render();
  }
}

// Match normalizeMessageAttachments in the host. Recheck after async reads
// so two concurrent picks cannot silently truncate one another's selection.
function fitsComposer(target, count) {
  const limit = 8;
  if (!target) return false;
  if (target.composerAttachments.length + count <= limit) return true;
  notify({level:'error',text:t('每次最多添加 {limit} 个附件。本批未添加，请分批发送。',{limit})});
  return false;
}

async function appendComposerFiles(files, targetDraft) {
  if (!fitsComposer(targetDraft.destination(),files.length)) return;
  const nextAttachments = [];
  for (const file of files) {
    const kind = detectAttachmentKindFromFile(file);
    if (!kind) {
      notify({level:'error',text:t('暂不支持 {name}。这里可以添加图片、视频、音频和 PDF。', { name: file.name })});
      continue;
    }
    // Photos up to 100 MB are sent as a bounded copy; videos up to 500 MB are uploaded as a file; other files keep 20 MB.
    const limit = kind === 'image' || kind === 'video' ? attachmentLimit(kind) : 20 * MB;
    if (file.size > limit) {
      notify({level:'error',text:t('{name} 超过 {limit} MB，未添加。', { name: file.name, limit: limit / MB })});
      continue;
    }
    const copy = kind === 'image' ? await makeTransferCopy(file).catch(() => null) : null;
    let url = copy?.url;
    if (kind === 'video') {
      chatState.attachmentUploading = file.name; render();
      try { url = (await uploadVideoFile(file)).url; }
      catch (error) { notify({level:'error',text:t('{name} 上传失败：{reason}', { name: file.name, reason: error.message })}); continue; }
      finally { chatState.attachmentUploading = null; }
    }
    url ||= await readFileAsDataUrl(file);
    nextAttachments.push({
      id: crypto.randomUUID(),
      kind,
      url,
      title: file.name,
      fileName: file.name,
      mimeType: copy?.mimeType || file.type || (isPdfFile(file) ? 'application/pdf' : ''),
      sizeLabel: copy ? t('{size} · 发送 {width}×{height} 副本', { size: formatFileSize(file.size), width: copy.width, height: copy.height }) : formatFileSize(file.size),
    });
  }

  const target = targetDraft.destination();
  if (target && nextAttachments.length && fitsComposer(target,nextAttachments.length)) {
    target.composerAttachments = [...target.composerAttachments, ...nextAttachments];
    if (target === chatState) chatState.composerAttachmentMenuOpen = false;
  }
}

function openComposerAttachmentPicker(accept) {
  const source = attachmentTarget();
  if (!source) return;
  // The shell can replace its hidden inputs on every render. Each native
  // picker owns its callback, not the global selection at change time.
  const input = document.querySelector('#composer-attachment-input')?.cloneNode(false) || document.createElement('input');
  input.removeAttribute('id');
  input.type = 'file';
  input.multiple = true;
  input.accept = accept;
  input.onchange = () => {
    return queueComposerFiles(input.files, source).catch(error => notify({level:'error',text:error.message}));
  };
  chatState.composerAttachmentMenuOpen = false;
  input.click();
  render();
}

async function promptComposerLinkAttachment() {
  const source = attachmentTarget();
  if (!source) return;
  const value = await requestText({ title:t('添加链接'), value:'https://',
    validate: value => { try { const url = new URL(value.trim()); if (['http:','https:'].includes(url.protocol) && url.hostname && !url.username && !url.password) return ''; } catch {} return t('请输入完整的 http 或 https 链接'); }
  });
  if (!source.current() || source.destination() !== chatState) return;
  const url = String(value || '').trim();
  if (!url) {
    return;
  }
  if (!/^https?:\/\//i.test(url)) {
    notify({level:'error',text:t('请输入完整的 http 或 https 链接')});
    return;
  }
  // Reuse the same classifier as text-paste promotion so YouTube / audio /
  // video / PDF / plain web pages produce identical kind / mimeType / title
  // regardless of how the user attached them.
  const promoted = promoteTextUrlsToAttachments(url, chatState.composerAttachments);
  if (!promoted.length) {
    // URL was already in composerAttachments — silently no-op.
    chatState.composerAttachmentMenuOpen = false;
    render();
    return;
  }
  const enriched = promoted.map(a => ({
    ...a,
    id: crypto.randomUUID(),
    sizeLabel: '',
  }));
  if (!fitsComposer(chatState,enriched.length)) return;
  chatState.composerAttachments = [...chatState.composerAttachments, ...enriched];
  chatState.composerAttachmentMenuOpen = false;
  render();
}

function hasFileTransfer(event) {
  const types = Array.from(event.dataTransfer?.types || []);
  return types.includes('Files');
}

function composerDropTargetFromEvent(event) {
  if (!(event.target instanceof Element)) {
    return null;
  }
  return event.target.closest('.composer-input-frame');
}

function setComposerDragActive(active) {
  const nextValue = Boolean(active);
  if (chatState.composerDragActive === nextValue) {
    return;
  }
  chatState.composerDragActive = nextValue;
  render();
}

function voiceContext() {
  const settings = getBootstrap()?.settings || {};
  return JSON.stringify([settings.activeView, settings.selectedProjectId, settings.selectedChatId,
    isOverview(), currentOwner(), chatState.editorEpoch, newChatSelection().agentId]);
}

const voiceInput = createVoiceInput({
  getContext: voiceContext,
  onChange: state => {
    const samePhase = state.status === chatState.voice.status && state.sessionID === chatState.voice.sessionID;
    setVoiceState(state);
    const preview = document.querySelector('.voice-preview-body');
    if (samePhase && voiceInputActive(state) && preview) {
      // Partial words must not rebuild the chat, interrupt scrolling or break IME typing.
      preview.textContent = state.preview || t('识别内容将进入输入框，不会自动发送。');
      return;
    }
    render();
  },
  onCommit: text => {
    appendComposerText(text);
    window.requestAnimationFrame(() => {
      const composer = document.querySelector('#composer');
      if (!(composer instanceof HTMLTextAreaElement)) return;
      composer.focus();
      composer.selectionStart = composer.selectionEnd = composer.value.length;
    });
  },
});

function stopVoiceCaptureIfNeeded() {
  if (voiceInputActive(chatState.voice)) voiceInput.cancel();
}

function handleVoiceBridgeEvent(detail = {}) { voiceInput.receive(detail); }

function toggleVoiceInput() {
  if (voiceInputActive(chatState.voice)) { voiceInput.stop(); return; }
  if (voiceCallActive(chatState.voiceCall)) voiceCall.end();
  stopCurrentTts();
  voiceInput.start(voiceLanguage() || currentLanguage());
}

// Live voice call (2026-11-16, desktop-ui/voiceCall.js). Dictation's context
// rule plus the chat's own Agent: another view, project, chat or Agent hangs up.
function voiceCallContext() {
  const settings = getBootstrap()?.settings || {};
  const agentId = (!isOverview() && activeChat()?.agentId) || newChatSelection().agentId;
  return [settings.activeView, settings.selectedProjectId, settings.selectedChatId, agentId].join('|');
}

// Partial words change only the transcript line; anything else re-renders.
function voiceCallOnlyPartialChanged(next, previous) {
  return ['sessionID', 'phase', 'muted', 'replying', 'lines', 'error', 'notice', 'echoCancellation'].every(key => next[key] === previous[key]);
}

const voiceCall = createDirectVoiceCall({
  getContext: voiceCallContext,
  stopOtherAudio: () => { stopCurrentTts(); stopVoiceCaptureIfNeeded(); },
  readSettings: () => ({ language: currentLanguage() }),
  onChange: state => {
    const partialOnly = voiceCallOnlyPartialChanged(state, chatState.voiceCall);
    chatState.voiceCall = state;
    const transcript = document.querySelector('.voice-call .voice-preview-body');
    if (partialOnly && transcript && state.partial) { transcript.textContent = state.partial; return; }
    render();
  },
});

function handleVoiceCallBridgeEvent(detail = {}) { voiceCall.receive(detail); }
export function endVoiceCall() { voiceCall.end(); }
// app.js after page data changed: a different view, chat, project or Agent hangs up.
export function checkVoiceCallContext() { voiceCall.checkContext(); }
export function setVoiceCallEndpoint(value) {
  const endpoint = Number(value);
  if (!VOICE_CALL_ENDPOINTS.includes(endpoint)) return;
  try { localStorage.setItem(VOICE_CALL_ENDPOINT_KEY, String(endpoint)); } catch {}
  voiceCall.setEndpoint(endpoint);
}

async function handleCreateChat({
  mode = getBootstrap().settings.activeMode,
  projectId = newChatSelection().projectId ?? null,
  agentId = newChatSelection().agentId || 'main',
  preserveComposer = false,
  selection = newChatSelection(),
} = {}) {
  const previousOwner = currentOwner(), previousEpoch = chatState.editorEpoch;
  const payload = await chatApi.createChat({ mode, projectId, agentId, modelSelection:selection.model, ...(selection.reasoning ? { reasoningChoice:selection.reasoning } : {}), contextArtifactIds:selection.artifactIds });
  const created = payload?.createdChatId;
  if (typeof created !== 'string' || !created.trim()) throw new Error(t('请刷新后重试'));
  // The level belongs to the chat it was picked for. The next one starts from the model's own again.
  setNewChatReasoning(null);
  // Selection is just a view preference. Another window may have moved it
  // after persistence. Do not navigate a changed editor or borrow that id.
  if (previousOwner !== currentOwner() || previousEpoch !== chatState.editorEpoch ||
      payload.settings?.selectedChatId !== created || payload.activeChat?.id !== created) return created;
  // A failed create must not expose the previously selected chat as the
  // destination of a retry. Commit the navigation only after acceptance.
  if (!preserveComposer) forgetChatDraft(null);
  leaveOverview();
  applyBootstrap(payload);
  selectEditor(created);
  return created;
}

function continuationTarget(chatId, bootstrap = getBootstrap()) {
  const summary = bootstrap?.chats?.find(row => row.id === chatId);
  const chat = bootstrap?.activeChat?.id === chatId ? bootstrap.activeChat : summary;
  const key = summary?.continuationKey;
  if (!chat || !chatId || !bootstrap.settings?.config || !/^[a-f0-9]{64}$/.test(key || '')) return null;
  const project = bootstrap.projects?.find(row => row.id === chat.projectId);
  if (chat.projectId && (!project || project.deletedAt || project.deleted)) return null;
  const agentId = chat.agentId || 'main';
  const agent = conversationAgents(bootstrap, {overview:true,newProjectId:chat.projectId,keepId:agentId})
    .find(row => row.id === agentId);
  if (!agent) return null;
  const selection = chat.modelSelection, config = bootstrap.settings.config;
  const connection = connectionAppearance(config, selection);
  const mode = bootstrap.settings.selectedChatId === chatId ? bootstrap.settings.activeMode : chat.mode;
  const signature = JSON.stringify([key, agentId, chat.projectId || null, mode, agent.model || '',
    selection?.mode || '', selection?.model || '', selection?.profileId || selection?.portable?.connectionID || '',
    config.authMode, config.provider, connection.key, chat.contextArtifactIds || [], project?.knowledgeIds || []]);
  return {key, signature};
}

function holdNotes(chatId, notes, independent, announce = true) {
  if (!notes.length) return;
  const pendingNotes = notes.map(({id, text}) => ({id, text}));
  const draft = {composer:pendingNotes.map(row => row.text).join('\n'),
    composerAttachments:[], composerRetry:null, pendingNotes};
  if (independent) editorFor(chatId).recoveredDrafts.push(draft);
  else returnFailedDraft(chatId, draft);
  if (announce) notify({level:'error',text:t('补充内容是否送达还未确认。已保留草稿，请核对后再发送。')});
}

function scheduleFollowUp() {
  const state = chatState;
  if (!state.followUps.length || state.followUpPending || state.sending || state.agentSelectionSaving) return;
  state.followUpPending = true;
  setTimeout(() => {
    state.followUpPending = false;
    if (state !== chatState || state.sending || state.agentSelectionSaving) return;
    // Recheck after the timer or another chat's send has released the slot.
    while (state.followUps.length) {
      const next = state.followUps.shift();
      const unchanged = next.revision == null || (next.chatId === currentOwner() &&
        state.draftRevision === next.revision && !state.composer && !state.composerAttachments.length);
      const current = unchanged && next.target.signature === continuationTarget(next.chatId)?.signature;
      if (turnLifecycle({...next.facts,current}).decision === 'continue') {
        void handleSendMessage(next, 'supplement');
        return;
      }
      holdNotes(next.chatId, next.notes, true);
      render();
    }
  }, 0);
}

// Commit to the manual request without waiting for an HTTP acknowledgement.
// Retire BOTH stages of the old turn before dispatch. No old note may be
// appended to, or automatically sent after, the new request in this chat.
function supersedeContinuations(chatId) {
  const pending = chatState.pendingTurns.get(chatId);
  if (pending) reconcileTurn(pending, chatId, true);
  chatState.followUps = chatState.followUps.filter(item => {
    if (item.chatId !== chatId) return true;
    holdNotes(chatId, item.notes, true);
    return false;
  });
}

function reconcileTurn(turn, chatId, hold = false) {
  if (turn.settled || turn.discarded) return;
  const target = turn.continuationTarget;
  const receipt = turn.supplementReceipt;
  const current = !!target && target.signature === continuationTarget(chatId)?.signature;
  const requiresReview = hold || !!turn.capacityRefused;
  const {decision, facts, followUp, unknown} = settleSupplements(turn.supplements, receipt, {
    delivered:turn.delivered, current, requiresReview,
  });
  if (decision === 'wait') {
    chatState.pendingTurns.set(chatId, turn);
    return;
  }
  turn.settled = true;
  chatState.pendingTurns.delete(chatId);
  if (decision !== 'continue') {
    holdNotes(chatId, [...followUp, ...unknown], !!receipt || requiresReview || !current, turn.delivered);
    return;
  }
  holdNotes(chatId, unknown, false, turn.delivered);
  if (!chatId || !followUp.length) return;
  // Accepted entries already have an owner and a delivery receipt. If the
  // editor changes before dispatch, require a manual review in that chat.
  const revision = followUp.some(note => note.status === 'accepted' || note.status === 'pending') ? turn.revision : null;
  chatState.followUps.push({chatId, target, revision, facts, continuationOf:turn.requestId, notes:followUp, content:followUp.map(row=>row.text).join('\n'),
    voiceTurn:turn.followVoice, mode:turn.sendMode});
  scheduleFollowUp();
}

async function sendSupplement(chatId, text) {
  const limit = AGENT_LOOP_CONTRACT.supplement.maxChars;
  if (text.length > limit) {
    notify({level:'error',text:t('补充消息最多 {limit} 个字符。内容已保留，请分段发送。',{limit})});
    return;
  }
  const turn = chatState.activeTurn;
  const afterId = turn.supplements.at(-1)?.id;
  const live = draftDestination(chatId);
  const entry = {id:crypto.randomUUID(), text, status:'pending'};
  turn.supplements.push(entry);
  chatState.composer = '';
  turn.revision = chatState.draftRevision;
  chatState.pendingNotes = null;
  chatState.commandToken = null;
  chatState.slashPalette.open = false;
  resetComposerHistoryNavigation();
  // The request can take seconds. Clear the visible field in the same input
  // event, before later keystrokes can echo back the first supplement.
  const field = document.querySelector('form[data-form="composer"] #composer');
  if (field) field.value = '';
  render();
  // A receipt lookup has no live execution of its own. Never send a new
  // note into a still-running request with the same durable ID.
  if (turn.replayOnly) { entry.status = 'unknown'; return; }
  try {
    const result = await chatApi.postSupplement(chatId, text, turn.requestId, entry.id, afterId);
    if (result.status === 413) {
      // The turn's remaining review space can be below the field limit.
      // A late refusal must never restore an already settled draft twice.
      if (turn.settled || turn.discarded || !live()) return;
      // A successor can already have received 409 for the missing predecessor.
      // Never send it as a standalone instruction after removing this note.
      turn.capacityRefused = true;
      turn.supplements = turn.supplements.filter(item => item !== entry);
      holdNotes(chatId, [entry], false, false);
      notify({level:'error', text:t('本轮无法再容纳这段补充，已保留全文。请拆分或另发。')});
      if (turn !== chatState.activeTurn) reconcileTurn(turn, chatId);
      render();
      return;
    }
    entry.status = result.ok ? 'accepted' : result.status === 409 ? 'rejected' : 'unknown';
  } catch { entry.status = 'unknown'; }
  if (turn.settled || turn.discarded || !live()) return;
  if (turn === chatState.activeTurn && chatState.sending) {
    if (entry.status === 'accepted') chatState.supplementsSent.push(text);
    if (entry.status === 'rejected') chatState.supplementsAfterTurn.push(text);
  } else {
    reconcileTurn(turn, chatId);
  }
  render();
}

function editorMatches(owner, epoch, form) {
  return owner === currentOwner() && owner === chatState.draftOwner &&
    epoch === chatState.editorEpoch && (isOverview() || (activeChat()?.id ?? null) === owner) &&
    (!form || (form.isConnected && form.dataset.editorEpoch === String(epoch)));
}

async function handleSendMessage(prepared = null, source = 'task', form = null) {
  const submittedAt=globalThis.performance?.now?.();
  const composerOwner = currentOwner(), epoch = chatState.editorEpoch;
  // Never select another draft as a side effect of submitting the visible one.
  const usesEditor = !prepared || source === 'team';
  if (usesEditor && (!editorMatches(composerOwner, epoch, form) ||
      (prepared && (prepared.chatId ?? null) !== composerOwner))) {
    notify({level:'error', text:t('对话已切换。请核对草稿后再发送。')});
    render();
    return;
  }
  if (!prepared && replyRunsElsewhere()) {
    // The other reply goes on in the background; this window turns to the chat it shows.
    if ((chatState.composer.trim() || chatState.composerAttachments.length) && runCanBeLeft()) {
      await leaveRun();
      if (currentOwner() === composerOwner) await handleSendMessage(null, source);
      return;
    }
    // Pressing send here used to do nothing at all while the hint offered a follow-up.
    if (chatState.composer.trim() || chatState.composerAttachments.length) notify({ text: t('另一段对话正在回复，结束后才能在这里发送；可以先写好。') });
    return;
  }
  if (!prepared && chatState.sending && chatState.activeTurn && !voiceInputActive(chatState.voice) && chatState.composer.trim() && chatState.streamingChatId && chatState.streamingChatId === activeChat()?.id) {
    await sendSupplement(chatState.streamingChatId, chatState.composer.trim());
    return;
  }
  if (chatState.sending || chatState.agentSelectionSaving || (!prepared && voiceInputActive(chatState.voice))) return;
  const preparedVoice = prepared?.voiceTurn === true;
  const content = prepared ? prepared.content : chatState.composer.trim();
  const attachments = prepared ? [] : [...chatState.composerAttachments];
  if (!content && !attachments.length) return;

  const selection = structuredClone(newChatSelection());
  if (!prepared) {
    if (!validateImageDraft()) return;
    if (content && !isLiteralRecovery(chatState, composerOwner, content) &&
        await handleComposerCommand(content.startsWith('/') ? commandReceipt(composerOwner) : null)) return;
    if (chatState.sending || chatState.agentSelectionSaving || !editorMatches(composerOwner, epoch, form) ||
        chatState.composer.trim() !== content || chatState.composerAttachments.length !== attachments.length ||
        attachments.some((item, i) => item !== chatState.composerAttachments[i])) return;
  }

  // Tracks whether the user clicked Stop mid-stream. Read in the finally
  // block to decide between flushing the buffered TTS tail (good run) and
  // dropping it (aborted run — a half-finished sentence would otherwise
  // play seconds after the Stop click).
  // Prepared commands may reuse their editable options object. Keep a
  // snapshot of what was sent so a later edit cannot mutate a retry key.
  const draftImage = prepared ? structuredClone(imageTaskForSend(prepared, composerOwner)) : peekImageTask(composerOwner);
  const previous = usesEditor && chatState.composerRetry?.chatId === composerOwner ? chatState.composerRetry : null;
  const requestedTeam = prepared?.teamPlan ? structuredClone(prepared.teamPlan) : (!prepared && previous?.content === content &&
    !attachments.length && !draftImage ? previous?.teamPlan : null) || null;
  let sendWasAborted = false;
  let sendError = '';
  let sendSucceeded = false;
  let receivedTerminal = false;

  // prepared.newChat: a voice call started without a chat; like a typed first message, it creates one.
  let chatId = source === 'team' ? composerOwner : prepared?.chatId || (prepared?.newChat ? null : composerOwner);
  const callObserver = prepared?.observer || voiceCall.observerFor(chatId);
  const targetChat = () => chatId && (activeChat()?.id === chatId ? activeChat() : getBootstrap()?.chats?.find(item => item.id === chatId));
  const imageReplay = Boolean(prepared?.imageTask?.retryOf && chatId);
  // Compare editable fields. A restored image uses 'auto' in the editor,
  // but replays must still carry the original action and full options.
  const matches = item => matchesRetry(item, content, attachments, draftImage, requestedTeam, !prepared);
  const imageAttempts = imageReplay ? [...(chatState.imageRetries.get(chatId)?.values() || [])] : [];
  const retry = imageReplay ? imageAttempts.find(matches) : matches(previous) ? previous : null;
  const prior = imageReplay ? imageAttempts.find(item => item.imageTask?.retryOf === draftImage?.retryOf) : previous;
  const risk = usesEditor && chatState.restartRisk;
  const retryAction = turnLifecycle({
    action:'retry', exact:!!retry && !risk, interrupted:!!(risk || prior?.interrupted),
    paid:!!(risk || draftImage || prior?.imageTask || prior?.imageRisk || requestedTeam || prior?.teamPlan),
    sameContent:prior?.content === content, explicitRestart:source === 'restart' && !!retry && !risk,
  }).decision;
  if (retryAction === 'confirm') {
    const accepted = await requestText({
      title:t('重新执行可能重复计费'),
      description:t('上次请求的结果还不确定。你已修改参数，确认后将作为新请求发送。'),
      confirmOnly:true, confirmLabel:t('重新执行'),
    });
    if (accepted === null || chatState.sending || chatState.agentSelectionSaving ||
        !editorMatches(composerOwner, epoch, form)) return;
    if (usesEditor && (chatState.composer.trim() !== content ||
        previous !== chatState.composerRetry || risk !== chatState.restartRisk)) return;
    if (imageReplay && (chatId !== composerOwner || chatState.imageRetries.get(chatId)?.get(prior.requestId) !== prior)) return;
    if (!prepared && !matchesRetry({content,attachments,imageTask:draftImage,teamPlan:requestedTeam},
        content,chatState.composerAttachments,peekImageTask(composerOwner),requestedTeam,true)) return;
  }
  if (!prepared) imageTaskForSend(null, composerOwner);
  const restart = retryAction === 'confirm' || (retryAction === 'new' && source === 'restart');
  const continuationKey = source === 'supplement' ? prepared.target.key
    : restart ? null : retry?.continuationKey;
  const continuationOf = source === 'supplement' ? prepared.continuationOf
    : restart ? null : retry?.continuationOf;
  const preserveSelection = source === 'supplement' || retry?.preserveSelection === true;
  const inTargetView = () => currentOwner() === chatId && (!preserveSelection ||
    (!isOverview() && getBootstrap()?.settings?.activeView === 'chat'));
  const voiceTurn = preparedVoice || retry?.voiceTurn === true;
  const mode = retry?.mode || prepared?.mode || (chatId && chatId === composerOwner ? getBootstrap()?.settings?.activeMode : null)
    || targetChat()?.mode || (isOverview() ? 'chat' : getBootstrap()?.settings?.activeMode || 'chat');
  const teamPlan = retry?.teamPlan ?? requestedTeam;
  const imageTask = retry?.imageTask ?? draftImage;
  // Separate the service's inferred task from editable request fields. A
  // replay must preserve the original ID and omit originally absent options.
  let resolvedImage = retry?.resolvedImage;
  chatState.sending = true;
  if (chatId && source !== 'supplement') supersedeContinuations(chatId);
  const portraitConnection = chatReasoning(targetChat() || null);
  chatState.activeTurn = createTurnPresentation(restart ? crypto.randomUUID()
    : retry?.requestId || prepared?.requestId || crypto.randomUUID());
  chatState.activeTurn.tier = portraitConnection.tier;
  chatState.activeTurn.sendMode = mode;
  chatState.activeTurn.supplements = [];
  chatState.activeTurn.replayOnly = retryAction === 'replay' && !!retry?.chatId && retry.interrupted === true;
  chatState.activeTurn.continuationTarget = chatId ? continuationTarget(chatId) : null;
  chatState.activeTurn.reservedImage = imageTask;
  if (chatId) {
    delete chatState.portraitReports[chatId];
    delete chatState.portraitPoses[chatId];
  }
  closeModelPicker();
  chatState.thinkingSince = Date.now();
  chatState.sendAbortController = new AbortController();
  let previousBootstrap = cloneBootstrapState(getBootstrap());
  const turnRequestId = chatState.activeTurn.requestId;
  resetStreamingAssistant();
  chatState.streamingChatId = chatId;
  if (usesEditor) {
    chatState.composer = '';
    resetComposerHistoryNavigation();
    if (!prepared) {
      retireAttachmentReads(composerOwner);
      chatState.composerAttachments = [];
    }
    chatState.composerRetry = null;
    chatState.restartRisk = null;
    chatState.pendingNotes = null;
    chatState.composerAttachmentMenuOpen = false;
  }
  const turn = chatState.activeTurn;
  turn.revision = chatState.draftRevision;
  if (chatId && !preserveSelection && currentOwner() === chatId) {
    applyOptimisticUserMessage({
      chatId,
      content,
      attachments,
    });
  }
  render();

  try {
    if (!chatId) {
      chatId = await handleCreateChat({ preserveComposer:true, mode, selection,
        agentId:selection.agentId || 'main', projectId:selection.projectId ?? null });
      chatState.activeTurn.continuationTarget = continuationTarget(chatId);
      // Creating the chat itself changes the editor. Do not mistake the
      // new, empty owner for an edit made since this request was sent.
      if (currentOwner() === chatId && chatState.draftOwner === chatId) turn.revision = chatState.draftRevision;
      // The call that spoke this first sentence moves into the chat it created.
      if (voiceTurn) voiceCall.adoptChat(chatId, callObserver);
      previousBootstrap = cloneBootstrapState(getBootstrap());
      if (currentOwner() === chatId) applyOptimisticUserMessage({
        chatId,
        content,
        attachments,
      });
      render();
    }

    chatState.streamingChatId = chatId;
    chatState.streamingAssistantText = '';
    render();

    if (voiceTurn && prepared?.direct && !pendingCallApproval(chatId) && (!prepared.direct.weather || activeChatAgentProfile()?.capabilities?.network === true)) {
      if (!callObserver?.isCurrent()) { sendWasAborted = true; await refreshBootstrap(); return; }
      await chatApi.saveLiveExchange({chatId, question:content, answer:prepared.direct.text, id:prepared.direct.id}, chatState.sendAbortController.signal);
      receivedTerminal = sendSucceeded = true;
      callObserver?.acceptDirect(prepared.direct);
      await refreshBootstrap();
      return;
    }

    // Start streaming TTS session
    if (_isTtsActive() && !callObserver && !voiceCallActive(chatState.voiceCall)) await _streamTtsStart();

    const onEvent = createTurnReceiver({ turn, chatId, submittedAt, callObserver, portraitKey: portraitConnection.key,
      onImageTask: value => { if (value.action !== 'unknown' || !resolvedImage) resolvedImage = value; }, renderStreamingFast, patchLiveRunSteps });
    const result = await streamApi('/api/chat/send/stream', {
      deferDrain: true,
      method: 'POST',
      // A lost submission may never have reached the server. An exact ID
      // lookup must not silently turn into the first paid execution.
      headers:{
        ...(!voiceTurn && !callObserver ? {'x-melo-text-stream':'revisions-v1'} : {}),
        ...(turn.replayOnly ? {'x-melo-replay-only':'1'} : {}),
      },
      body: {
        requestId: turnRequestId,
        ...(preserveSelection ? {preserveSelection:true} : {}),
        ...(continuationKey ? {continuationKey} : {}),
        ...(continuationOf ? {continuationOf} : {}),
        chatId,
        content,
        attachments,
        ...(imageTask ? { imageTask } : {}),
        ...(teamPlan ? {teamPlan} : {}),
        ...(voiceTurn ? { voiceTurn: true } : {}),
        mode,
      },
      signal: chatState.sendAbortController.signal,
      onEvent,
    }).catch(error => rejoinRun(error, turn, chatId, onEvent));

    receivedTerminal = true;
    sendSucceeded = deliveryPhase(result) === 'complete';
    if (imageReplay) {
      const retries = chatState.imageRetries.get(chatId);
      retries?.delete(retry?.requestId);
      if (!retries?.size) chatState.imageRetries.delete(chatId);
    }
    // Carry identity information, never a full bootstrap, across late acknowledgements.
    turn.supplementReceipt = supplementReceipt(turn.supplements, result);
    if (turn.replayOnly) turn.supplementReceipt.replayed = true;
    // Even a background receipt can invalidate an old target. It must not
    // navigate or replace the workspace being edited in the foreground.
    if (result?.bootstrap && chatState.activeTurn.continuationTarget?.signature !==
        continuationTarget(chatId, result.bootstrap)?.signature) {
      chatState.activeTurn.continuationTarget = null;
    }
    if (!turn.discarded) reconcileNotes(chatId, turn.supplementReceipt.usedSupplementIds);
    if (sendSucceeded && !result.replayed) notifyLocalCompletion();
    if (!inTargetView()) return;
    if (preserveSelection && result?.bootstrap &&
        (result.bootstrap.settings?.selectedChatId !== chatId ||
         result.bootstrap.settings?.activeView !== 'chat')) return;
    if (result?.bootstrap) {
      applyBootstrap(result.bootstrap);
    } else {
      await refreshBootstrap();
    }
  } catch (error) {
    // Once the stream returned done, a view refresh cannot turn the
    // completed request back into a pending (possibly billable) draft.
    if (receivedTerminal) {
      notify({level:'error',text:t('请求已完成。请刷新对话查看结果，无需重发。')});
      return;
    }
    // Another chat needed the window. The run goes on, and nothing about it is uncertain.
    if (turn.left) return;
    sendError = error?.message || '';
    const stopped = chatState.sendAbortController?.signal.aborted === true;
    if (stopped || isAbortError(error)) {
      sendWasAborted = true;
      // Bug audit U4: no more scene events arrive after Stop — finish the
      // run's scene locally and re-read scenes + chat once the server has
      // persisted its cancelled scene and the [工具轨迹] message.
      cancelLiveScene(chatState.activeTurn?.runId || null, { chatId });
      for (const delay of [800, 2500]) setTimeout(() => {
        if (!chatState.sending && inTargetView()) refreshBootstrap().catch(() => {});
      }, delay);
      try {
        if (inTargetView()) await refreshBootstrap();
      } catch {}
    } else if (continuationKey && error.code === 'CONTINUATION_CHANGED') {
      // This may be a replay after a lost response. Keep the literal text
      // for review, without a stale request ID or continuation constraint.
      const notes = prepared?.notes || [{id:turnRequestId, text:content}];
      if (!turn.discarded) holdNotes(chatId, notes, true);
      return;
    } else if (chatId && inTargetView()) {
      try { await refreshBootstrap(); }
      catch {
        if (previousBootstrap && inTargetView()) setBootstrap(previousBootstrap);
      }
    }
    // A partial image or an optimistic question is not a persisted final reply.
    const saved = activeChat()?.id === chatId && activeChat()?.messages?.find(row =>
      row.role === 'assistant' && row.metadata?.turnRequestId === turnRequestId &&
      Array.isArray(row.metadata.usedSupplementIds));
    // The service says whether a turn makes a picture. A connection lost before it said so leaves that open;
    // a turn stopped before that never got as far as a picture.
    const imageRisk = retry?.imageRisk || !!resolvedImage && !(stopped ? ['none','analyze','unknown'] : ['none','analyze']).includes(resolvedImage.action);
    const recovery = turnLifecycle({
      action:'failure', paid:!!(imageRisk || imageTask || teamPlan || imageReplay), code:error.code,
      saved:!!saved, discarded:turn.discarded === true, cancelled:stopped, interrupted:retry?.interrupted,
    });
    if (recovery.decision === 'discard') return;
    if (recovery.decision === 'settle') {
      receivedTerminal = true;
      turn.supplementReceipt = {replayed:true, usedSupplementIds:saved.metadata.usedSupplementIds};
      reconcileNotes(chatId, saved.metadata.usedSupplementIds);
      if (imageReplay) {
        const retries = chatState.imageRetries.get(chatId);
        retries?.delete(retry?.requestId || turnRequestId);
        if (!retries?.size) chatState.imageRetries.delete(chatId);
      }
      return;
    }
    if (recovery.decision === 'recover' || recovery.decision === 'park') {
      const owner = chatId || composerOwner;
      const identity = {requestId:turnRequestId, chatId:owner, mode, attachments, preserveSelection, voiceTurn, continuationKey, continuationOf,
        content, imageTask, teamPlan, resolvedImage,
        imageRisk, interrupted:recovery.interrupted};
      if (imageReplay) {
        // A paid retry and an unrelated editor draft must coexist.
        if (!chatState.imageRetries.has(owner)) chatState.imageRetries.set(owner, new Map());
        const entries = chatState.imageRetries.get(owner);
        if (retry) entries.delete(retry.requestId);
        entries.set(turnRequestId,identity);
      } else if (usesEditor || source === 'supplement' || (prepared && !voiceTurn)) {
        const draft = {composer:content, composerAttachments:attachments, imageTask, composerRetry:identity};
        // Prepared tasks have no editor to overwrite. An intervening edit
        // (even if cleared again) also calls for a separate recovery.
        if (recovery.decision === 'park' || (!usesEditor && source !== 'supplement') ||
            (usesEditor && turn.revision !== chatState.draftRevision)) {
          editorFor(owner).recoveredDrafts.push(draft);
        } else returnFailedDraft(owner, draft);
        if (currentOwner() === owner) chatState.composerAttachmentMenuOpen = false;
      }
    }
    // The inline recovery row already explains a lost image response.
    if (!sendWasAborted && (!imageReplay || error.code !== 'STREAM_INTERRUPTED')) notify({level:'error',text:error.message});
  } finally {
    turn.delivered = sendSucceeded;
    if (!turn.left && (receivedTerminal || turn.terminalFrame)) chatState.settledRuns.add(turnRequestId);
    turn.reservedImage = null;
    turn.followVoice = voiceTurn || voiceCall.activeFor(chatId);
    chatState.supplementsSent = [];
    chatState.supplementsAfterTurn = [];
    reconcileTurn(turn, chatId || composerOwner);
    chatState.activeTurn = null;
    chatState.sendAbortController = null;
    chatState.thinkingSince = 0;
    chatState.activeToolCalls = [];
    setToolPermissions([]);

    // Stop button behaviour: when the user aborted the stream, the buffered
    // partial sentence in _streamTts.buffer is half a thought — flushing it
    // would have the assistant speak garbled fragments seconds after the
    // click. Discard the buffer AND tell the server to abort any synthesis
    // already on its way (covers the queue path + speak-text fast paths).
    try {
      if (sendWasAborted || !sendSucceeded) {
        try { await chatApi.clearSpeechQueue(); } catch {}
        try { await chatApi.stopSpeech(); } catch {}
        _streamTtsReset();
      } else if (_isTtsActive() && !callObserver && !voiceCallActive(chatState.voiceCall)) {
        await _streamTtsFlush();
      } else {
        _streamTtsReset();
      }
    } finally {
      resetStreamingAssistant();
      chatState.sending = false;
      scheduleFollowUp();
      render();
      callObserver?.onSettled({ ok: sendSucceeded, aborted: sendWasAborted, error: sendError });
      turn.onReleased?.();
    }
  }
}

// The connection broke, not the run: read it again from the service. When the
// service does not know the run, the first error stands and the draft comes back.
async function rejoinRun(error, turn, chatId, onEvent) {
  if (error?.code !== 'STREAM_INTERRUPTED' || !turn.runId || turn.replayOnly) throw error;
  const signal = chatState.sendAbortController?.signal;
  return joinRun({ chatId, requestId:turn.requestId }, { signal, onEvent }).catch(second => {
    const unknown = ['STREAM_INTERRUPTED', 'RUN_NOT_FOUND'].includes(second?.code) && !signal?.aborted;
    throw unknown ? error : second;
  });
}

// A previous read may have left a recovery in the editor. Park the exact
// request while observing it, never the user's newer text or image options.
function parkInterruptedDraft(chatId, requestId) {
  const editor = editorFor(chatId), retry = editor.composerRetry;
  if (retry?.requestId !== requestId || !retry?.interrupted ||
      !matchesRetry(retry, editor.composer, editor.composerAttachments, peekImageTask(chatId), retry.teamPlan, true)) return;
  editor.recoveredDrafts.push({ composer:editor.composer, composerAttachments:editor.composerAttachments,
    composerRetry:retry, imageTask:retry.imageTask ? consumeImageTask(chatId) : null });
  Object.assign(editor, { composer:'', composerAttachments:[], composerRetry:null });
}

function retireInterruptedDraft(chatId, requestId) {
  const editor = editorFor(chatId);
  editor.recoveredDrafts = editor.recoveredDrafts.filter(item => item.composerRetry?.requestId !== requestId);
  if (editor.composerRetry?.requestId === requestId) editor.composerRetry = null;
  const retries = chatState.imageRetries.get(chatId);
  retries?.delete(requestId);
  if (!retries?.size) chatState.imageRetries.delete(chatId);
}

// Shows a run this window did not start, or left: the window was closed and
// opened again, or the user came back to a chat whose run went on without it.
async function attachRun({ chatId, requestId, startedAt }) {
  parkInterruptedDraft(chatId, requestId);
  const portrait = chatReasoning(activeChat());
  const turn = Object.assign(createTurnPresentation(requestId), { phase:'waiting', tier:portrait.tier, sendMode:activeChat()?.mode || 'chat',
    supplements:[], continuationTarget:continuationTarget(chatId), revision:chatState.draftRevision });
  const controller = new AbortController();
  Object.assign(chatState, { sending:true, activeTurn:turn, sendAbortController:controller, thinkingSince:startedAt || Date.now() });
  resetStreamingAssistant();
  chatState.streamingChatId = chatId;
  render();
  try {
    // The page data can be older than the question.
    if (!activeChat()?.messages?.some(row => row.metadata?.turnRequestId === requestId)) await refreshBootstrap().catch(() => {});
    const result = await joinRun({ chatId, requestId }, { signal:controller.signal,
      onEvent:createTurnReceiver({ turn, chatId, speak:false, portraitKey:portrait.key, renderStreamingFast, patchLiveRunSteps }) });
    turn.delivered = deliveryPhase(result) === 'complete';
    if (turn.delivered && result.messageSaved !== false && !turn.discarded) retireInterruptedDraft(chatId, requestId);
    // Notes sent by the window that is gone, and not used by the reply, come back here.
    const known = new Set(turn.supplements.map(entry => entry.id));
    (result.unusedSupplementIds || []).forEach((id, index) => {
      if (!known.has(id)) turn.supplements.push({ id, text:result.unusedSupplements?.[index] || '', status:'accepted' });
    });
    turn.supplementReceipt = supplementReceipt(turn.supplements, result);
    reconcileNotes(chatId, turn.supplementReceipt.usedSupplementIds);
    if (turn.delivered) notifyLocalCompletion();
    if (currentOwner() !== chatId) return;
    if (result.bootstrap) applyBootstrap(result.bootstrap);
    else await refreshBootstrap();
  } catch (error) {
    if (turn.left) return;
    const stopped = isAbortError(error);
    if (stopped) cancelLiveScene(turn.runId || null, { chatId });
    // It ended before this window could join. The saved reply is in the page data.
    else if (error.code !== 'RUN_NOT_FOUND') notify({level:'error',text:error.message});
    if (currentOwner() === chatId) await refreshBootstrap().catch(() => {});
  } finally {
    if (!turn.left && turn.terminalFrame) chatState.settledRuns.add(requestId);
    // A fresh live list is the authority for reattachment. Let the first
    // retry go through immediately; repeated EOF must not spin on that list.
    if (!turn.left && !turn.terminalFrame && !controller.signal.aborted) {
      const tries = chatState.reconnect?.requestId === requestId ? chatState.reconnect.tries + 1 : 1;
      const delay = tries === 1 ? 0 : Math.min(15000, 1000 * 2 ** (tries - 2));
      chatState.reconnect = { requestId, tries, at:Date.now() + delay };
    }
    chatState.supplementsSent = [];
    chatState.supplementsAfterTurn = [];
    reconcileTurn(turn, chatId);
    Object.assign(chatState, { activeTurn:null, sendAbortController:null, thinkingSince:0, activeToolCalls:[], sending:false });
    setToolPermissions([]);
    resetStreamingAssistant();
    scheduleFollowUp();
    render();
    turn.onReleased?.();
  }
}

function leaveRun() {
  const turn = chatState.activeTurn;
  turn.left = true;
  const released = new Promise(resolve => { turn.onReleased = resolve; });
  chatState.sendAbortController.abort();
  return released;
}

/** This window received the end of this run, so an older list that still holds it is out of date. */
const endedHere = requestId => chatState.settledRuns.has(requestId) && !chatState.stoppedRuns.has(requestId);
const settledHere = requestId => chatState.settledRuns.has(requestId) || chatState.activeTurn?.requestId === requestId;
/** The request that the newest reply of the open chat answers. Null while that reply is only a picture on its way (see `saved` above). */
const savedReply = () => {
  const metadata = activeChat()?.messages?.findLast(row => row.role === 'assistant')?.metadata;
  return Array.isArray(metadata?.usedSupplementIds) && metadata.turnRequestId || null;
};

/** The runs of the service, whenever they are read and whenever the page changes: the chat in view shows its own run. */
function followRuns(runs) {
  const reconnect = chatState.reconnect;
  clearTimeout(reconnect?.timer);
  if (reconnect && !runs.some(row => row.requestId === reconnect.requestId)) chatState.reconnect = null;
  if (isOverview() || getBootstrap()?.settings?.activeView !== 'chat' || chatState.agentSelectionSaving || voiceCallActive(chatState.voiceCall)) return;
  const chatId = activeChat()?.id;
  // The list can be a few seconds old: a run that was stopped or ended here is over.
  const run = chatId && runs.find(row => row.chatId === chatId && row.status !== 'stopping' &&
    !chatState.stoppedRuns.has(row.requestId) && !chatState.settledRuns.has(row.requestId));
  if (!run || chatState.streamingChatId === chatId) return;
  if (!chatState.sending && reconnect && run.requestId === reconnect.requestId && reconnect.at > Date.now()) {
    reconnect.timer = setTimeout(() => followRuns(runs), reconnect.at - Date.now());
    reconnect.timer.unref?.();
    return;
  }
  if (!chatState.sending) void attachRun(run);
  else if (runCanBeLeft()) void leaveRun().then(() => followRuns(runs));
}

function handleStopSending() {
  if (!chatState.sending || !chatState.sendAbortController) {
    return;
  }

  const { chatId, requestId } = { chatId:chatState.streamingChatId, requestId:chatState.activeTurn.requestId };
  chatState.stoppedRuns.add(requestId);
  // The run belongs to the service. Without this request it would go on unseen.
  if (chatId) chatApi.stopRun({ chatId, requestId }).catch(error => {
    chatState.stoppedRuns.delete(requestId);
    notify({level:'error',text:t('没能停止任务：{reason}',{reason:error.message})});
  });
  chatState.sendAbortController.abort();
}

function _positionAgentDropdown() {
  const chip = document.querySelector('[data-action="toggle-agent-selector"]');
  const dropdown = document.querySelector('.agent-selector-dropdown');
  if (!chip || !dropdown) return;
  // A fixed child of the transformed composer still inherits its containing
  // block; the top layer gives this menu actual viewport coordinates.
  if (typeof dropdown.showPopover === 'function') {
    if (!dropdown.matches(':popover-open')) dropdown.showPopover();
  } else {
    document.querySelector('#app').appendChild(dropdown);
  }
  placePopover(dropdown, chip);
}

function updateThreadAutoFollow(scroller) {
  if (!(scroller instanceof HTMLElement)) {
    return;
  }

  if (getBootstrap()?.settings?.activeView !== 'chat' || !activeChat()) {
    return;
  }

  const maxScroll = Math.max(scroller.scrollHeight - scroller.clientHeight, 0);
  const distanceFromBottom = Math.max(0, maxScroll - scroller.scrollTop);
  // Only moving up means that the user is reading further up. Content that grew below, or a page update that put the
  // position back, reports a scroll away from the bottom as well: the end of a long answer then stayed out of view.
  const movedUp = scroller.scrollTop < chatState.lastKnownScrollTop - 1;
  const nextAutoFollow = distanceFromBottom <= 56 || (chatState.threadAutoFollow && !movedUp);
  const autoFollowChanged = nextAutoFollow !== chatState.threadAutoFollow;
  chatState.threadAutoFollow = nextAutoFollow;
  // Always track the last known scroll position so we can restore it after re-renders
  chatState.lastKnownScrollTop = scroller.scrollTop;

  // If the auto-follow state flipped (user scrolled away from, or back to, the
  // bottom), we need a render so the "jump to latest" floating button shows or
  // hides. Skipping this render means the button only appears on the next
  // unrelated render — e.g. not until the next streaming chunk arrives — which
  // feels laggy when the user scrolls up after streaming has finished.
  //
  // Marked as `background: true` so the scroll guard above defers it past any
  // momentum-scroll in flight — jump-to-latest button visibility is allowed
  // to lag a few hundred ms, but tearing down the scroller mid-momentum kills
  // the user's swipe and is what they reported as "拉到底跳到这" on 2026-05-05.
  if (autoFollowChanged) {
    render({ background: true });
  }
}

function syncThreadViewport() {
  const chat = activeChat();
  if (
    getBootstrap()?.settings?.activeView !== 'chat' ||
    !chat?.messages?.length
  ) {
    chatState.lastThreadScrollSignature = '';
    chatState.lastThreadChatId = null;
    chatState.threadAutoFollow = true;
    return;
  }

  const isNewThread = chatState.lastThreadChatId !== chat.id;
  if (isNewThread) {
    chatState.lastThreadChatId = chat.id;
    chatState.threadAutoFollow = true;
    chatState.lastKnownScrollTop = 0;
  }

  const signature = `${chat.id}:${chat.messages.length}:${chat.updatedAt || ''}:${
    chatState.highlightedMessageId || ''
  }:${chatState.streamingChatId === chat.id ? chatState.streamingAssistantText.length : 0}:${
    chatState.sending && chatState.streamingChatId === chat.id ? 1 : 0
  }`;
  if (signature === chatState.lastThreadScrollSignature) {
    return;
  }

  chatState.lastThreadScrollSignature = signature;
  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => {
      const scroller = document.querySelector('.thread-scroll-region');
      const highlightedMessage = chatState.highlightedMessageId
        ? document.querySelector(`[data-message-id="${chatState.highlightedMessageId}"]`)
        : null;
      if (highlightedMessage instanceof HTMLElement) {
        chatState.threadAutoFollow = false;
        highlightedMessage.scrollIntoView({ block: 'center', behavior: 'auto' });
        return;
      }

      if (!chatState.threadAutoFollow) {
        // Restore the user's saved scroll position — new DOM starts at 0
        if (scroller instanceof HTMLElement && chatState.lastKnownScrollTop > 0) {
          scroller.scrollTop = chatState.lastKnownScrollTop;
        }
        return;
      }

      if (scroller instanceof HTMLElement) {
        scroller.scrollTop = scroller.scrollHeight;
      }
    });
  });
}

function retryMissingImages({ chatId, query, task }) {
  if (chatState.sending || chatState.agentSelectionSaving || !chatId || !editorMatches(chatId, chatState.editorEpoch) || !task?.retryOf) return false;
  return handleSendMessage({ chatId, content: query || '继续图片任务', imageTask: task });
}

// Code mode keeps the same editor, workspace and session during disclosure.
function toggleInspector({trigger}) {
  const layout = trigger.closest('.code-layout');
  if (!layout) return;
  const button = layout.querySelector('[data-action="toggle-code-inspector"]');
  const previewWasOpen = dismissReadingPreviews();
  const expanded = trigger === button && (previewWasOpen || layout.dataset.inspector !== 'true');
  chatState.inspectorOpen = expanded;
  layout.dataset.inspector = String(expanded);
  button.setAttribute('aria-expanded', String(expanded));
  layout.querySelector('.code-sidebar').hidden = !expanded;
  (expanded ? layout.querySelector('[data-action="close-code-inspector"]') : button).focus();
}

// Click actions (formerly `case` branches of app.js's click dispatch),
// registered once by app.js through the feature registry.
export const chatActions = {
  'pick-reasoning-level': async ({ trigger }) => {
    const { model, effort } = trigger.dataset, choice = effort ? { effort, model } : null;
    const chat = isOverview() ? null : activeChat();
    trigger.closest('details').open = false;
    if (chat) applyBootstrapPreservingDrafts(await chatApi.updateChat(chat.id, { reasoningChoice: choice }));
    else setNewChatReasoning(choice);
    render();
    document.querySelector('.reasoning-picker > summary')?.focus({ preventScroll: true });
  },
  'close-code-inspector': toggleInspector,
  'toggle-code-inspector': toggleInspector,
  'delete-active-chat': async () => {
    if(activeChat()) await handleDeleteChat(activeChat().id);
  },
  'recover-chat-draft': () => { recoverDraft(); render(); },
  'restart-interrupted-send': async ({trigger} = {}) => {
    const owner = currentOwner();
    if (chatState.sending || !editorMatches(owner, chatState.editorEpoch)) return;
    if (trigger?.dataset.imageRequest) {
      const entries = chatState.imageRetries.get(owner);
      const item = [...(entries?.values() || [])].find(row=>row.requestId === trigger.dataset.imageRequest);
      if (item && ['new','resume'].includes(trigger.dataset.retryMode)) {
        await handleSendMessage(item, trigger.dataset.retryMode === 'new' ? 'restart' : 'retry');
      }
      return;
    }
    const retry = chatState.composerRetry;
    if (!retry || (trigger?.dataset.request && trigger.dataset.request !== retry.requestId)) return;
    await handleSendMessage(null, 'restart');
  },
  'stop-chat-command': async ({ trigger }) => {
    const handle = trigger.dataset.handle;
    const chatId = activeChat()?.id;
    const call = chatState.activeToolCalls.find(item => item.handle === handle && item.commandActive);
    if (!call || call.stopPending || !chatId || chatState.streamingChatId !== chatId) return;
    call.stopPending = true;
    render();
    try { await chatApi.stopCommand(chatId, handle); }
    catch (error) { call.stopPending = false; notify({ level: 'error', text: error.message }); render(); }
  },
  'stop-send': () => {
    handleStopSending();
  },
  'save-video-knowledge': async ({ trigger }) => {
    const message = activeChat()?.messages?.find(m => m.id === trigger.dataset.messageId);
    const attachment = message?.attachments?.find(a => a.id === trigger.dataset.attachmentId);
    const entry = message && attachment ? videoExtraction(message, attachment) : null;
    if (!entry) { notify({level:'error',text:t('这段视频还没有处理结果。')}); return; }
    try { applyBootstrap(await chatApi.saveArtifact({ ...videoKnowledgeNote(attachment, entry), projectId: activeChat()?.projectId || null })); (chatState.savedVideoKnowledge ||= {})[attachment.id] = true; render(); }
    catch (error) { notify({level:'error',text:error.message}); }
  },
  'send-choice': async ({ trigger }) => {
    const { chat, option } = shownChoice(trigger);
    // The page shows an older state of the conversation: draw it as it is now.
    if (!option) { render(); return; }
    if (replyRunsElsewhere()) {
      if (!runCanBeLeft()) { notify({ text: t('另一段对话正在回复，结束后才能在这里发送；可以先写好。') }); return; }
      await leaveRun();
      if (activeChat()?.id !== chat.id) return;
    }
    // The draft in the composer stays as it is.
    await handleSendMessage({ chatId: chat.id, content: option.label });
  },
  'extend-choice': ({ trigger }) => {
    const { option, options } = shownChoice(trigger);
    if (option) setComposerText(draftWithOption(chatState.composer, option, options));
    render();
    focusComposerSoon();
  },
  'thread-load-earlier': () => {
    // Long-thread render window: reveal the next 60 older messages. The
    // thread signature (chat id / length / updatedAt) does not change, so
    // render() restores the raw scrollTop — which would now point INTO
    // the freshly inserted older content. Anchor on the first visible
    // message instead (same helpers as the viz-hydration path) and shift
    // scrollTop by the height the new content added above it; fall back
    // to a plain scrollHeight delta when no anchor is available (e.g.
    // the scroller was within the auto-follow threshold of the bottom).
    const chat = activeChat();
    if (!chat) return;
    const scroller = document.querySelector('.thread-scroll-region');
    const anchor = scroller instanceof HTMLElement ? captureThreadAnchor(scroller) : null;
    const previousHeight = scroller instanceof HTMLElement ? scroller.scrollHeight : 0;
    const previousTop = scroller instanceof HTMLElement ? scroller.scrollTop : 0;
    chatState.threadWindow ||= {};
    expandThreadWindow(chatState.threadWindow, chat.id, 60);
    render();
    const nextScroller = document.querySelector('.thread-scroll-region');
    if (nextScroller instanceof HTMLElement) {
      if (!(anchor && restoreThreadAnchor(anchor))) {
        nextScroller.scrollTop = previousTop + (nextScroller.scrollHeight - previousHeight);
      }
      chatState.lastKnownScrollTop = nextScroller.scrollTop;
      // Viz cards (if any) hydrate async and grow above the viewport —
      // re-pin once the frame after the swap settles.
      if (anchor) requestAnimationFrame(() => restoreThreadAnchor(anchor));
    }
  },
  'jump-to-topic': ({ trigger }) => {
    // A "回到话题" marker: bring the topic's first message into the window and scroll to it.
    prepareThreadNavigation({ highlightedMessageId: trigger.dataset.messageId, autoFollow: false });
    render();
  },
  'scroll-thread-to-bottom': () => {
    // User clicked the floating "jump to latest" arrow. Re-enable
    // auto-follow so subsequent streaming chunks keep the view pinned to
    // the bottom, and snap to bottom immediately (instant, not smooth —
    // a smooth animation fires scroll events mid-animation that would
    // briefly flip auto-follow back off and make the button flicker).
    chatState.threadAutoFollow = true;
    chatState.lastKnownScrollTop = 0;
    const scroller = document.querySelector('.thread-scroll-region');
    if (scroller instanceof HTMLElement) {
      scroller.scrollTop = scroller.scrollHeight;
    }
    render();
  },
  'pick-slash-skill': ({ trigger }) => {
    // Phase 3.3.3 — replace the "/<query>" prefix with "/<skillId> " and
    // close the palette. Leaving a trailing space lets the user type args
    // immediately (e.g., "/pdf-maker summarize <file>").
    const skillId = trigger.dataset.skillId || '';
    if (skillId) {
      chatState.composer = `/${skillId} `;
      chatState.slashPalette.open = false;
      chatState.slashPalette.query = '';
      chatState.slashPalette.selectedIndex = 0;
      render();
      // Refocus the composer and move cursor to end after render.
      queueMicrotask(() => {
        const ta = document.querySelector('#composer');
        if (ta) {
          ta.focus();
          ta.setSelectionRange(ta.value.length, ta.value.length);
        }
      });
    }
  },
  'run-chat-team': async ({ trigger }) => {
    const chat=isOverview() ? null : activeChat(), content=chatState.composer.trim();
    if(!content) {notify({level:'error',text:t('请先在输入框写下团队任务。')});return;}
    const team=collectTeamPlan(trigger.closest('[data-team-scope]'));
    if(team.error) {notify({level:'error',text:t(team.error)});return;}
    await handleSendMessage({chatId:chat?.id,content,teamPlan:team.plan}, 'team');
  },
  'toggle-composer-attachment-menu': () => {
    chatState.composerAttachmentMenuOpen = !chatState.composerAttachmentMenuOpen;
    render();
  },
  'pick-composer-attachment': ({ trigger }) => {
    openComposerAttachmentPicker(trigger.dataset.accept || 'image/*,video/*,audio/*');
  },
  'add-link-attachment': async () => {
    await promptComposerLinkAttachment();
  },
  'remove-composer-attachment': ({ trigger }) => {
    chatState.composerAttachments = chatState.composerAttachments.filter(
      attachment => attachment.id !== trigger.dataset.attachmentId,
    );
    render();
  },
  'cancel-voice-input': () => {
    voiceInput.cancel();
  },
  'toggle-voice-input': () => {
    toggleVoiceInput();
  },
  'toggle-voice-call': () => {
    if (globalThis.meloDirectVoiceAvailable !== true) {
      notify({ level: 'error', text: t('当前安装的 Melo 还不支持语音通话，更新 Melo 后再试。'), scope: 'chat' });
      return;
    }
    if (voiceCallActive(chatState.voiceCall)) voiceCall.end();
    else voiceCall.start();
  },
  'configure-voice-call': () => {
    voiceCall.end();
    globalThis.webkit?.messageHandlers?.meloVoice?.postMessage({ action: 'callSettings', language: currentLanguage() });
  },
  'mute-voice-call': () => {
    voiceCall.setMuted(!chatState.voiceCall.muted);
  },
  'interrupt-voice-call': () => {
    voiceCall.interrupt();
  },
  'speak-message': async ({ trigger }) => {
    await handleSpeakMessage(trigger);
  },
  'toggle-agent-selector': () => {
    chatState.agentSelectorOpen = !chatState.agentSelectorOpen;
    render();
    if (chatState.agentSelectorOpen) document.querySelector('.agent-selector-row.is-selected')?.focus({ preventScroll: true });
  },
  'select-chat-agent': async ({ trigger }) => {
    const agentId = trigger.dataset.agentId;
    // Allowed during a reply: the running turn keeps the Agent it started with; this applies next.
    if (chatState.agentSelectionSaving || !allChatAgentProfiles().some(a=>a.id===agentId)) return;
    const chat = !isOverview() ? activeChat() : null;
    chatState.agentSelectionSaving=true; render();
    try {
      if(chat) applyBootstrapPreservingDrafts(await chatApi.updateChat(chat.id, {agentId}));
      else selectNewChatAgent(agentId);
      chatState.agentSelectorOpen=false;
    } finally {chatState.agentSelectionSaving=false;scheduleFollowUp();render();}
  },
};

// Form submits (formerly `case` branches of app.js's submit listener).
export const chatForms = {
  'composer': async ({ form } = {}) => {
    await handleSendMessage(null, 'task', form);
  },
};

// 'input' listener branch for the composer textarea, called at its old
// position. Returns true when it handled the event.
export function handleComposerInput(target) {
  if (target.id === 'composer') {
    const id = activeChat()?.id;
    if (id && target.value.trim() && target.value !== chatState.composer && chatState.portraitPoses[id] !== 'input') {
      chatState.portraitPoses[id] = 'input';
      syncConversationPortrait('');
    }
    if (target.value !== chatState.composer) {
      chatState.pendingNotes = null;
      chatState.commandToken = null;
    }
    chatState.composer = target.value;
    resetComposerHistoryNavigation();
    syncComposerTextareaHeight();
    // Phase 3.3.3 — open/close slash palette based on current composer value.
    const slashQuery = parseSlashQuery(target.value);
    if (slashQuery !== null) {
      if (!chatState.slashPalette.open
          || chatState.slashPalette.query !== slashQuery) {
        chatState.slashPalette.open = true;
        chatState.slashPalette.query = slashQuery;
        chatState.slashPalette.selectedIndex = 0;
        render();
      }
    } else if (chatState.slashPalette.open) {
      chatState.slashPalette.open = false;
      chatState.slashPalette.query = '';
      chatState.slashPalette.selectedIndex = 0;
      render();
    }
    return true;
  }
  return false;
}

// 'change' listener branch for the composer's hidden file input, at its old
// position inside the listener's try (errors still reach notify). Returns
// false or the pending upload, which the listener awaits.
export function handleComposerFileChange(target) {
  if (target.id === 'composer-attachment-input') {
    return queueComposerFiles(target.files);
  }
  return false;
}

// The document drag-and-drop listeners' bodies (the composer drop target);
// app.js keeps the registrations in their order.
export function handleComposerDragOver(event) {
  if (!hasFileTransfer(event)) {
    return;
  }

  event.preventDefault();
  const isComposerTarget = Boolean(composerDropTargetFromEvent(event));
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = isComposerTarget ? 'copy' : 'none';
  }
  setComposerDragActive(isComposerTarget);
}

export function handleComposerDragLeave(event) {
  if (!hasFileTransfer(event)) {
    return;
  }

  const relatedTarget = event.relatedTarget;
  if (
    relatedTarget instanceof Element &&
    relatedTarget.closest('.composer-input-frame')
  ) {
    return;
  }

  if (!composerDropTargetFromEvent(event)) {
    setComposerDragActive(false);
  }
}

export async function handleComposerDrop(event) {
  if (!hasFileTransfer(event)) {
    return;
  }

  event.preventDefault();
  const frame = composerDropTargetFromEvent(event);
  const destination = frame && attachmentTarget(frame.closest('form[data-form="composer"]'));
  setComposerDragActive(false);

  if (!destination) {
    return;
  }

  try {
    await queueComposerFiles(event.dataTransfer?.files, destination);
  } catch (error) {
    notify({level:'error',text:error.message});
  }
}

export function handleComposerDragEnd() {
  setComposerDragActive(false);
}

// 'keydown' listener branches for the chat Agent picker (Escape, arrow
// keys), at their old position between the model picker's Escape and arrow
// branches. Returns true when handled.
export function handleAgentSelectorKeydown(event, target) {
  if (chatState.agentSelectorOpen && event.key === 'Escape') {
    event.preventDefault();
    chatState.agentSelectorOpen = false;
    render();
    document.querySelector('[data-action="toggle-agent-selector"]')?.focus({ preventScroll: true });
    return true;
  }
  if (chatState.agentSelectorOpen && target?.closest('#agent-selector-panel') && ['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
    event.preventDefault();
    const options = [...document.querySelectorAll('.agent-selector-row:not(:disabled)')];
    const index = options.indexOf(target);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
    options[next]?.focus();
    return true;
  }
  return false;
}

// A row picked with the arrow keys may lie outside the part of the list in view.
const showPickedSlashSkill = () => document.querySelector('.slash-palette-item.is-active')?.scrollIntoView?.({ block: 'nearest' });

// 'keydown' listener branches for the composer — slash palette navigation,
// prompt history (ArrowUp / ArrowDown at the edges), Enter to send — at their
// old position. Returns false, true, or the pending send, which the listener
// awaits.
export function handleComposerKeydown(event, target) {
  // Phase 3.3.3 — slash palette keyboard navigation. Intercepts arrow keys,
  // Enter, and Escape when the palette is open so they don't fall through to
  // composer history, send, or other handlers.
  if (target?.id === 'composer' && chatState.slashPalette.open) {
    const matches = slashPaletteMatches();
    if (event.key === 'Escape') {
      event.preventDefault();
      chatState.slashPalette.open = false;
      chatState.slashPalette.query = '';
      chatState.slashPalette.selectedIndex = 0;
      render();
      return true;
    }
    if (event.key === 'ArrowDown' && matches.length) {
      event.preventDefault();
      chatState.slashPalette.selectedIndex =
        (chatState.slashPalette.selectedIndex + 1) % matches.length;
      render();
      showPickedSlashSkill();
      return true;
    }
    if (event.key === 'ArrowUp' && matches.length) {
      event.preventDefault();
      chatState.slashPalette.selectedIndex =
        (chatState.slashPalette.selectedIndex - 1 + matches.length) % matches.length;
      render();
      showPickedSlashSkill();
      return true;
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && matches.length && !event.shiftKey) {
      event.preventDefault();
      const pick = matches[
        Math.min(
          Math.max(0, chatState.slashPalette.selectedIndex | 0),
          matches.length - 1,
        )
      ];
      if (pick) {
        chatState.composer = `/${pick.id} `;
        chatState.slashPalette.open = false;
        chatState.slashPalette.query = '';
        chatState.slashPalette.selectedIndex = 0;
        render();
        queueMicrotask(() => {
          const ta = document.querySelector('#composer');
          if (ta) {
            ta.focus();
            ta.setSelectionRange(ta.value.length, ta.value.length);
          }
        });
      }
      return true;
    }
  }

  if (
    target?.id === 'composer' &&
    event.key === 'ArrowUp' &&
    !event.shiftKey &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    target.selectionStart === 0 &&
    target.selectionEnd === 0
  ) {
    event.preventDefault();
    navigateComposerHistory('older');
    return true;
  }

  if (
    target?.id === 'composer' &&
    event.key === 'ArrowDown' &&
    !event.shiftKey &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    target.selectionStart === target.value.length &&
    target.selectionEnd === target.value.length
  ) {
    event.preventDefault();
    navigateComposerHistory('newer');
    return true;
  }

  if (
    target?.id === 'composer' &&
    shouldSendOnEnter(event, getBootstrap()?.settings?.localPreferences) &&
    !commandPaletteOpen()
  ) {
    event.preventDefault();
    return handleSendMessage(null, 'task', target.form);
  }
  return false;
}

// ── Hooks app.js calls (architecture plan P2c) ──────────────────────────────
// render() keeps its full re-render and its generic protections (typing /
// scroll guards, focused-input caret, nested and textarea scroll, content
// scroll, neural regions); the chat steps run where the inline code was:
//   captureComposerBeforeRender()        with the other captures (composer value / scrollTop)
//   captureThreadBeforeRender()          after the content scroll capture (thread scrollTop, viz anchor, signature)
//   restoreThreadScrollAfterRender(t)    after the content scroll restore
//   syncThreadViewport()                 after syncContentScrollbar(), before the Agent scroll restore
//   restoreComposerAfterRender(c)        after syncFileEditorGoToLine(), before the Agent editor restore
//   positionAgentDropdown(), syncVizBlocks()   after the focused-input restore
//   restoreVizAnchorAfterRender(t)       last
// Stream deltas do not go through render(): renderStreamingFast() patches the
// streaming bubble in place (handleSendMessage) and falls back to render().
// render(), with the other captures before the page update: the composer's
// value and scrollTop.
export function captureComposerBeforeRender() {
  const _savedComposer = document.querySelector('#composer');
  return _savedComposer ? { value: _savedComposer.value, top: _savedComposer.scrollTop } : null;
}

// render(), before the page update: the thread scroller's scrollTop, the viz
// anchor (also kept for the async viz hydration listener) and whether the
// thread content changes in this render.
export function captureThreadBeforeRender() {
  // Save thread scroll position separately — .thread-scroll-region is the actual chat scroller
  const _threadScroller = document.querySelector('.thread-scroll-region');
  const _savedThreadScroll = _threadScroller instanceof HTMLElement ? _threadScroller.scrollTop : -1;
  // Removing the thinking row can shorten the thread. Its clamped scroll
  // event may arrive after the answer has grown, looking like an upward swipe.
  // Only discard distance that was physically unreachable before this render.
  if (chatState.threadAutoFollow && _savedThreadScroll >= 0 && _savedThreadScroll < chatState.lastKnownScrollTop) {
    const maxScroll = Math.max(0, _threadScroller.scrollHeight - _threadScroller.clientHeight);
    chatState.lastKnownScrollTop = Math.min(chatState.lastKnownScrollTop, maxScroll);
  }

  // ── Viz-anchored scroll preservation ──────────────────────────────────────
  // When a message with a Demon viz card is rendered, the viz <div> starts as
  // a ZERO-HEIGHT shell and only grows after `syncVizBlocks()` hydrates it
  // into the actual renderer (SVG, canvas, scene3d). For scene3d cards the
  // WebGL mount is async (queueMicrotask inside Scene3DRenderer; fully
  // dynamic `import()` for globe-flight) — so the viz can grow hundreds of
  // pixels AFTER we've already restored scrollTop. That growth, applied
  // above the user's current viewport, shifts every later message down —
  // which manifests as "I scrolled to image 2 and the view jumped to image
  // 3". CSS `overflow-anchor: none` isn't enough in WKWebView.
  //
  // The fix: instead of (or in addition to) restoring scrollTop, ANCHOR on
  // whatever .message article was closest to the top of the viewport before
  // the swap. After the swap, find the element with the same data-message-id
  // and shift scrollTop by the delta between its old and new top offsets.
  // Also stash the anchor on the chat state so the async viz hydration path can
  // re-apply it once more after scene3d canvases finish mounting.
  //
  // SCOPE: only enable for chats that ACTUALLY contain a viz card. For plain
  // text chats the anchor system was a strict net-negative — every render
  // (streaming chunk, autosave, runtime poll, TTS state) ran a 5-retry
  // restoreThreadAnchor loop AND captureThreadAnchor's per-message
  // getBoundingClientRect scan, fighting the user's own scroll gestures
  // ("拖到底跳回中间") and forcing N layout reflows per render at
  // streaming cadence ("帧数明显不对，有卡顿"). User-reported 2026-05-05.
  // Use the same `isRenderableViz` predicate that renderVizMountHtml uses,
  // so a chat carrying ONLY legacy/invalid viz metadata (e.g.
  // `{ type: 'mermaid', source }` from older threads — preserved by the
  // hydration layer but never producing a real mount) does NOT erroneously
  // enable the anchor + 5-retry loop. Codex C-grade gate fix 2026-05-05.
  const _chat = activeChat();
  const _chatHasViz = !!(
    _chat &&
    Array.isArray(_chat.messages) &&
    _chat.messages.some(m => m && isRenderableViz(m.viz))
  );
  const _vizAnchor = _threadScroller instanceof HTMLElement && _chatHasViz
    ? captureThreadAnchor(_threadScroller)
    : null;
  chatState.pendingVizAnchor = _vizAnchor;

  // Compute whether thread content will change this render — if the signature matches the
  // last rendered signature it's a UI-only render (voice panel, checkbox, etc.) and we must
  // restore the thread scroll manually (syncThreadViewport returns early for same-signature).
  // If the signature differs, syncThreadViewport will scroll the thread; don't interfere.
  const _threadSig = _chat
    ? `${_chat.id}:${_chat.messages.length}:${_chat.updatedAt || ''}:${
        chatState.highlightedMessageId || ''
      }:${chatState.streamingChatId === _chat.id ? chatState.streamingAssistantText.length : 0}:${
        chatState.sending && chatState.streamingChatId === _chat.id ? 1 : 0
      }`
    : '';
  const _threadContentUnchanged = _threadSig === chatState.lastThreadScrollSignature;
  return { savedThreadScroll: _savedThreadScroll, vizAnchor: _vizAnchor, threadContentUnchanged: _threadContentUnchanged };
}

// render(), right after the content scroll restore and before
// syncThreadViewport().
export function restoreThreadScrollAfterRender({ savedThreadScroll: _savedThreadScroll, threadContentUnchanged: _threadContentUnchanged }) {
  // Restore thread scroll only on UI-only renders (same thread signature).
  // When thread content changed, syncThreadViewport handles scrolling — don't interfere.
  if (_savedThreadScroll >= 0 && _threadContentUnchanged) {
    const _newThread = document.querySelector('.thread-scroll-region');
    if (_newThread instanceof HTMLElement) {
      _newThread.scrollTop = _savedThreadScroll;
    }
  }
}

// render(), after syncFileEditorGoToLine() and before the Agent editor and
// focused-input restores: composer height, then its scrollTop when the
// draft is unchanged.
export function restoreComposerAfterRender(_savedComposerScroll) {
  syncComposerTextareaHeight();
  const _newComposer = document.querySelector('#composer');
  if (_newComposer && _savedComposerScroll?.value === _newComposer.value) {
    _newComposer.scrollTop = _savedComposerScroll.top;
  }
}

// render(), last: re-pin the viz anchor captured before the update.
export function restoreVizAnchorAfterRender({ vizAnchor: _vizAnchor }) {
  // Viz cards just grew (projectile SVG, tree layout, scene3d shells). Pin
  // the user's viewport to whatever message they were looking at BEFORE the
  // render ran. Scene3d canvases mount one microtask later, and globe-flight
  // mounts fully async — so we also re-apply the anchor on the next two
  // animation frames to catch that layout delta. See captureThreadAnchor()
  // for the "why".
  if (_vizAnchor) {
    restoreThreadAnchor(_vizAnchor);
    // Microtask — covers scene3d `queueMicrotask(build)` path.
    queueMicrotask(() => restoreThreadAnchor(_vizAnchor));
    // Two RAFs — covers the first paint after WebGL canvas is attached.
    requestAnimationFrame(() => {
      restoreThreadAnchor(_vizAnchor);
      requestAnimationFrame(() => restoreThreadAnchor(_vizAnchor));
    });
    // And one more after the globe-flight lazy import typically resolves
    // (probe + dynamic import + scene build). 600ms is a conservative upper
    // bound — if the anchor is already stable, restoreThreadAnchor short-
    // circuits at the 1px threshold.
    setTimeout(() => {
      restoreThreadAnchor(_vizAnchor);
      // Clear the stashed anchor on the chat state so stale references don't
      // leak — the async globe-flight path reads this to re-pin after it
      // finishes hydrating.
      if (chatState.pendingVizAnchor === _vizAnchor) chatState.pendingVizAnchor = null;
    }, 600);
  } else {
    chatState.pendingVizAnchor = null;
  }
}

// The 'melo:viz:hydrated' listener: a viz card finished hydrating and grew.
export function restorePendingVizAnchor() {
  if (chatState.pendingVizAnchor) {
    restoreThreadAnchor(chatState.pendingVizAnchor);
  }
}

// render(): the command palette and a permission prompt close the picker.
export function closeAgentSelector() {
  chatState.agentSelectorOpen = false;
}

// The click listener, before the action dispatch: a click outside the
// composer's attachment menu closes it (the listener renders later, only if
// no action handles the click). Returns true when it closed the menu.
export function closeAttachmentMenuOnOutsideClick(event) {
  if (
    chatState.composerAttachmentMenuOpen &&
    !event.target.closest('.composer-bottom-left')
  ) {
    chatState.composerAttachmentMenuOpen = false;
    return true;
  }
  return false;
}

// The click listener, after the model picker's outside-click close: a click
// outside the Agent chip and panel closes the picker.
export function closeAgentSelectorOnOutsideClick(event) {
  if (chatState.agentSelectorOpen && !event.target.closest('.agent-chip-anchor, #agent-selector-panel')) {
    chatState.agentSelectorOpen = false;
    render();
  }
}

// The same for the skill suggestions, which float above the page. What was typed stays.
export function closeSlashPaletteOnOutsideClick(event) {
  if (chatState.slashPalette.open && !event.target.closest('.composer-card')) {
    chatState.slashPalette = { open: false, query: '', selectedIndex: 0 };
    render();
  }
}

// toggle-model-picker (app.js): opening the model picker closes the
// attachment menu.
export function closeAttachmentMenu() {
  chatState.composerAttachmentMenuOpen = false;
}

// Navigation away from a search hit (open-view, search, switch-mode, file
// matches) drops the highlighted message.
export function clearHighlightedMessage() {
  chatState.highlightedMessageId = null;
}

// handleOpenNewChatHome (app.js, the new-chat navigation), at the position
// of the inline reset: stop a running capture and clear the composer.
export function resetComposerForNewChatHome() {
  stopVoiceCaptureIfNeeded();
  forgetChatDraft(null);
  selectEditor(null);
  setVoiceState({
    recording: false,
    preview: '',
    error: '',
    status: chatState.voice.supported ? 'ready' : 'idle',
  });
  chatState.composer = '';
  resetComposerHistoryNavigation();
  chatState.composerAttachments = [];
  chatState.composerAttachmentMenuOpen = false;
  chatState.composerDragActive = false;
}

// applyBootstrap (app.js): page data that changes the view, chat or project
// stops a running voice capture.
export function voiceCaptureActive() {
  return voiceInputActive(chatState.voice);
}

// handleRunTask (app.js): a task run is sent through the chat pipeline; the
// user's unsent draft (taken before the task is prepared) comes back unless
// they typed something new meanwhile.
export function takeComposerDraft() {
  return { owner:chatState.draftOwner, composer: chatState.composer, attachments: chatState.composerAttachments };
}
export function restoreComposerDraft(draft, sentContent) {
  if (draft.owner === currentOwner() && (!chatState.composer || chatState.composer === sentContent)) {
    chatState.composer = draft.composer;
    chatState.composerAttachments = draft.attachments;
  }
}

// The composer draft for app.js's slash commands (handleComposerCommand).
export function composerText() {
  return chatState.composer;
}
export function setComposerText(text) {
  chatState.commandToken = null;
  chatState.composer = text;
}
// The image task controls read the composer's attachments.
export function composerAttachments() {
  return chatState.composerAttachments;
}
// render(), the task panel and the 1 s thinking timer.
export function isSending() {
  return chatState.sending;
}

// Tests and diagnostics.
export const getState = () => chatState;

export { prepareThreadNavigation, stopVoiceCaptureIfNeeded, handleVoiceBridgeEvent, handleVoiceCallBridgeEvent, handleCreateChat, handleSendMessage, followRuns, settledHere, endedHere, savedReply, _positionAgentDropdown, updateThreadAutoFollow, syncThreadViewport, retryMissingImages };
