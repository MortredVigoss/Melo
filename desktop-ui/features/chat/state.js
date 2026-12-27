// Chat feature state (architecture plan P2c, 2026-10-19). Owned by this
// feature: app.js neither reads nor writes it (it asks the handle, e.g.
// isSending(), composerText()). Field names and initial values are the ones
// the moved code used on uiState, so `git log -L` / blame stay readable.
// Fields app.js used to create on first use start from an equivalent empty
// value. The bootstrap, the new-chat selection, the model picker, the tool
// permission queue and the TTS state stay in app.js (features/README.md).
import { voiceInputSupported } from '../../voiceInput.js';

function createChatState() {
  let composer = '', attachments = [], draftRevision = 0;
  return {
    // The running reply: one at a time across all chats.
    sending: false,
    inspectorOpen: false,
    sendAbortController: null,
    // Requests the user stopped here: the service may still list them for a moment.
    stoppedRuns: new Set(),
    // Requests whose end this window received itself; the runs feature says nothing about them.
    settledRuns: new Set(),
    reconnect: null,
    activeTurn: null,
    portraitPoses: Object.create(null),
    portraitReports: Object.create(null),
    thinkingSince: 0,
    // Streaming bubble of the running reply (renderStreamingFast patches it in place).
    streamingChatId: null,
    streamingAssistantText: '',
    // activeToolCalls: array of { id, name, arguments, status:'running'|'ok'|'error', output? }
    activeToolCalls: [],
    // Supplements typed while a reply runs: delivered to the server
    // (supplementsSent) or kept for the next message (supplementsAfterTurn).
    supplementsSent: [],
    supplementsAfterTurn: [],
    // { requestId, chatId, key, interrupted } of a failed send: an unchanged
    // resend in the same chat reuses the request id (sendRecovery).
    composerRetry: null,
    restartRisk: null,
    pendingNotes: null,
    // Per-chat drafts and a separate, temporary new-chat editor.
    draftOwner: null,
    editorEpoch: 0,
    imageRetries: new Map(),
    draftLifetimes: new Map(),
    drafts: new Map(),
    recoveredDrafts: [],
    pendingTurns: new Map(),
    followUps: [],
    followUpPending: false,
    get draftRevision() { return draftRevision; },
    get composer() { return composer; },
    set composer(text) {
      if (composer !== text) draftRevision++;
      composer = text;
    },
    composerHistoryIndex: -1,
    composerHistoryDraft: '',
    // Phase 3.3.3 — slash-command palette for the composer. Shown when the
    // composer value starts with "/<query>". Lists enabled skills whose id
    // or name matches the query; clicking an entry inserts "/<skill-id> "
    // into the composer so the user can keep typing arguments.
    slashPalette: {
      open: false,
      query: '',
      selectedIndex: 0,
    },
    voice: {
      supported: voiceInputSupported(),
      recording: false,
      status: 'idle',
      preview: '',
      error: '',
    },
    // Live voice call (desktop-ui/voiceCall.js); the native shell owns the audio.
    voiceCall: { sessionID: '', phase: 'idle', partial: '', muted: false, echoCancellation: true, onDevice: false, replying: false, lines: [], error: '', notice: '' },
    get composerAttachments() { return attachments; },
    set composerAttachments(value) {
      if (value !== attachments) draftRevision++;
      attachments = value;
    },
    composerAttachmentMenuOpen: false,
    composerDragActive: false,
    // File name of a video being uploaded before it can be sent.
    attachmentUploading: null,
    // Chat-side Agent picker.
    agentSelectorOpen: false,
    agentSelectionSaving: false,
    // Thread: highlighted search hit, per-chat "load earlier" expansion of the
    // message render window (chatId → extra messages beyond
    // THREAD_RENDER_WINDOW; see threadWindow.js), the viewport signature and
    // auto-follow, and the position restored after re-renders.
    highlightedMessageId: null,
    threadWindow: {},
    lastThreadScrollSignature: '',
    lastThreadChatId: null,
    threadAutoFollow: true,
    lastKnownScrollTop: 0,
    // Anchor captured before the page update so viz cards' async hydration
    // doesn't pull the user's viewport away from the message they were
    // reading. { messageId, viewportOffset } — see captureThreadBeforeRender().
    pendingVizAnchor: null,
    // Chat files panel and saved video notes (attachment id → true).
    savedVideoKnowledge: {},
  };
}

// Live binding: importers always see the current object.
export let chatState = createChatState();

export function resetChatState() {
  clearTimeout(chatState.reconnect?.timer);
  chatState = createChatState();
  return chatState;
}
