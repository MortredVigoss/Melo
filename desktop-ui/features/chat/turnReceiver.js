// The events of one running reply, turned into what the page shows. The window
// that sent the message and a window that joins a run later (attachRun) read
// the same stream; the service first repeats what already happened.
import { observeTurnPaint } from './turnTiming.js';
import { receiveReplyDelivery, createReplyDelivery } from '../../replyDelivery.js';
import { streamingDisplayText } from './streamingText.js';
import { syncConversationPortrait } from './conversationPortrait.js';
import { receiveTurnPresentation } from './turnPresentation.js';
import { voiceCallActive } from '../../voiceCall.js';
import { getBootstrap, render, bgRender, activeChat, isOverview, toolPermissions, setToolPermissions, _isTtsActive, _streamTtsPushChunk, setStreamTtsBuffer, _streamTtsOnToolCall, receiveExecutionScene } from './context.js';
import { chatState } from './state.js';

export function viewingChat(chatId) {
  return getBootstrap()?.settings?.activeView === 'chat' &&
    (isOverview() ? null : activeChat()?.id || null) === chatId;
}

/**
 * Returns the handler of the stream's events. `turn` owns the page as long as it
 * is chatState.activeTurn. `speak`: false for a window that joined the run, which
 * does not read a reply aloud from the middle.
 */
export function createTurnReceiver({ turn, chatId, submittedAt, callObserver = null, speak = true, portraitKey, onImageTask = () => {}, renderStreamingFast, patchLiveRunSteps }) {
  const turnRequestId = turn.requestId;
  const replyDelivery = createReplyDelivery();
  const paint=observeTurnPaint(submittedAt,()=>viewingChat(chatId) &&
    globalThis.document?.visibilityState!=='hidden' && (!chatState.activeTurn || chatState.activeTurn===turn));
  const signal = chatState.sendAbortController?.signal;
  let incomingDraft = '', activeVersion = 0, visibleVersion = 0, closedVersion = 0;
  let pendingPaint = null;
  function paintDraft(phaseChanged = false) {
    if (signal?.aborted || chatState.activeTurn !== turn || replyDelivery.finalReceived || turn.terminalFrame) return;
    const visible = streamingDisplayText(incomingDraft);
    const here = viewingChat(chatId);
    // A legacy sender has no revision identifier. Keep its rollback guard.
    if (!visible.trim() || (!activeVersion && visible.length < chatState.streamingAssistantText.length) ||
        visible === chatState.streamingAssistantText) {
      if (phaseChanged && here) render();
      return;
    }
    visibleVersion = activeVersion;
    chatState.streamingAssistantText = visible;
    showReadingPose();
    if (here && (phaseChanged || !renderStreamingFast())) render();
    if (here) paint(visible);
  }
  function finishDraft() {
    if (pendingPaint) paintDraft();
    pendingPaint = null;
    closedVersion = activeVersion;
    incomingDraft = '';
  }
  function showReadingPose() {
    if (chatState.portraitPoses[chatId] || !chatId) return;
    chatState.portraitPoses[chatId] = 'work';
    if (activeChat()?.id === chatId) syncConversationPortrait('work');
  }
  return message => {
    if (chatState.activeTurn !== turn || (message.event === 'delta' && replyDelivery.finalReceived)) return;
    if (message.event === 'delta') {
      const version = Number.isSafeInteger(message.payload?.draftVersion) ? message.payload.draftVersion : 0;
      if (signal?.aborted || turn.terminalFrame || version < activeVersion || (version && version <= closedVersion)) return;
      if (version > activeVersion || message.payload?.restart) {
        activeVersion = version;
        incomingDraft = '';
        pendingPaint = null;
      }
    }
    if (message.event === 'reply_text' && message.payload?.final) pendingPaint = null;
    // Only an explicit terminal frame retires a server run. EOF, malformed
    // frames and a request to leave the window are not acknowledgements.
    if (['done', 'error', 'aborted'].includes(message.event)) turn.terminalFrame = true;
    const visibleChat = viewingChat(chatId);
    // The stream (re)starts and repeats every question and tool that is still open. What ended while it was cut is not repeated.
    if (message.event === 'started') {
      chatState.activeToolCalls = [];
      if (toolPermissions().length) setToolPermissions([]);
      onImageTask({action:'unknown'});
    }
    if (message.event === 'image_task_resolved' && ['none','analyze','generate','edit'].includes(message.payload?.action)) {
      onImageTask({action:message.payload.action, count:message.payload.count});
    }
    callObserver?.onEvent(message.event, message.payload);
    if (message.event === 'execution_scene') { receiveExecutionScene(message.payload?.scene); patchLiveRunSteps(message.payload?.scene?.chatId); }
    const previousPhase = chatState.activeTurn?.phase;
    const previousTier = chatState.activeTurn?.tier;
    receiveTurnPresentation(chatState.activeTurn, message.event, message.payload);
    if (message.event === 'reasoning_effort' && chatState.activeTurn?.requestId === turnRequestId && chatState.activeTurn.tier) {
      chatState.portraitReports[chatId] = { key: portraitKey, tier: chatState.activeTurn.tier };
    }
    const phaseChanged = previousPhase !== chatState.activeTurn?.phase;
    if (phaseChanged && chatState.activeTurn?.phase === 'checking') finishDraft();
    // Paint text and its new status together; the first token used to rebuild the chat twice.
    const paintsText = message.event === 'delta' || (message.event === 'reply_text' && message.payload?.final === true && typeof message.payload.text === 'string');
    if ((phaseChanged || previousTier !== chatState.activeTurn?.tier) && !paintsText && (visibleChat || message.event === 'done')) render();
    const delivery = receiveReplyDelivery(replyDelivery, message.event, message.payload);
    if (speak && delivery.speechDelta && !callObserver && !voiceCallActive(chatState.voiceCall)) _streamTtsPushChunk(delivery.speechDelta);
    if (speak && typeof delivery.finalSpeechText === 'string' && _isTtsActive() && !callObserver && !voiceCallActive(chatState.voiceCall)) {
      setStreamTtsBuffer(delivery.finalSpeechText);
    }
    if (message.event === 'delta') {
      chatState.streamingChatId = chatId;
      incomingDraft = typeof message.payload?.text === 'string' ? message.payload.text : incomingDraft + (message.payload?.delta || '');
      if (!activeVersion || activeVersion !== visibleVersion || phaseChanged || !visibleChat ||
          globalThis.document?.hidden || typeof requestAnimationFrame !== 'function') {
        pendingPaint = null;
        paintDraft(phaseChanged);
      } else if (!pendingPaint) {
        const frame = () => {
          if (pendingPaint !== frame) return;
          pendingPaint = null;
          paintDraft();
        };
        pendingPaint = frame;
        requestAnimationFrame(frame);
      }
    } else if (message.event === 'tool_permission') {
      // Tool permission request: show dialog. Two payload shapes:
      //   tool-runner  → { requestId, toolId, args }
      //   file-safety  → { requestId, kind: 'file_safety', operation, ...payload }
      const payload = message.payload || {};
      const { requestId } = payload;
      if (!requestId) {
        // Malformed event — ignore.
      } else if (payload.kind === 'file_safety') {
        const { operation, ...rest } = payload;
        // De-dupe by requestId only — multiple distinct file ops can be
        // pending in parallel (e.g. delete stage 1 + a separate write).
        setToolPermissions(toolPermissions().filter(
          p => p.requestId !== requestId,
        ));
        toolPermissions().push({
          kind: 'file_safety',
          requestId,
          operation,
          agentId: payload.agentId,
          payload: rest,
        });
        render();
      } else if (payload.kind === 'task_scope') {
        // A member's task-scope card (A4-1): one entry per request, answered by app.js.
        setToolPermissions(toolPermissions().filter(p => p.requestId !== requestId));
        toolPermissions().push({ kind: 'task_scope', requestId, toolIds: Array.isArray(payload.toolIds) ? payload.toolIds : [], task: payload.task || '', label: payload.label || '', confirm: Array.isArray(payload.confirm) ? payload.confirm : null, address: payload.address || null, schedule: payload.schedule || null, agentId: payload.agentId });
        render();
      } else if (payload.toolId) {
        const { toolId, args } = payload;
        // Retransmissions replace only themselves; parallel calls need distinct decisions.
        setToolPermissions(toolPermissions().filter(
          p => p.requestId !== requestId,
        ));
        toolPermissions().push({
          kind: 'tool',
          requestId,
          toolId,
          args: args || {},
          agentId: payload.agentId,
        });
        render();
      }
    } else if (message.event === 'capability_request') {
      // Capability elevation (2026-10-20): the same queue as tool permissions;
      // the approvals feature renders and answers entries of kind 'capability'.
      const payload = message.payload || {};
      if (payload.requestId) {
        setToolPermissions(toolPermissions().filter(p => p.requestId !== payload.requestId));
        toolPermissions().push({ ...payload, kind: 'capability' });
        render();
      }
    } else if (message.event === 'capability_request_closed' || message.event === 'tool_permission_closed') {
      // Timed out, cancelled, budget ended or answered: the card goes away. A tool, file or
      // task-scope prompt the server stopped waiting for used to stay until the turn ended,
      // ahead of every newer prompt, and answering it only returned "Unknown or expired request".
      const requestId = message.payload?.requestId;
      if (requestId && toolPermissions().some(p => p.requestId === requestId)) {
        setToolPermissions(toolPermissions().filter(p => p.requestId !== requestId));
        render();
      }
    } else if (message.event === 'reply_text') {
      if (message.payload?.final === true && typeof message.payload.text === 'string') {
        chatState.streamingAssistantText = streamingDisplayText(message.payload.text);
        if (chatState.streamingAssistantText.trim()) showReadingPose();
        if (visibleChat && (phaseChanged || !renderStreamingFast())) render();
      }
      if (message.payload?.final && visibleChat) paint(chatState.streamingAssistantText);
    } else if (message.event === 'tool_calls_start') {
      finishDraft();
      // Discard intermediate TTS text ("我正在搜索...")
      if (speak && !callObserver && !voiceCallActive(chatState.voiceCall)) _streamTtsOnToolCall();
      // Mark as running
      const calls = message.payload?.calls || [];
      for (const c of calls) {
        const existing = chatState.activeToolCalls.find(t => t.id === c.id);
        if (existing) {
          existing.status = 'running';
        } else {
          chatState.activeToolCalls.push({ id: c.id, name: c.name, arguments: c.arguments, status: 'running' });
        }
      }
      if (visibleChat) render();
    } else if (['command_started', 'tool_output', 'command_finished'].includes(message.event)) {
      const { chatId: owner, callId, handle, text } = message.payload || {};
      if (owner !== chatId || !handle) return;
      const call = chatState.activeToolCalls.find(item => item.id === callId && item.status === 'running');
      if (!call) return;
      if (message.event === 'command_started') {
        Object.assign(call, { handle, liveText: '', commandActive: true, stopPending: false });
        if (visibleChat) bgRender();
      } else if (handle === call.handle && message.event === 'command_finished') {
        call.commandActive = false;
        if (visibleChat) bgRender();
      } else if (handle === call.handle && call.commandActive && typeof text === 'string') {
        call.liveText = text.slice(-4096);
        const output = document.getElementById(`command-output-${handle}`);
        if (output) { output.textContent = call.liveText; output.scrollTop = output.scrollHeight; }
      }
    } else if (message.event === 'tool_calls_done') {
      // Tools finished: update status.  G-1d slice 1.5 (2026-05-11):
      // capture `evidenceTrail` when present so devtools / a future
      // debug overlay (G-1f) can show which fallback tiers a search
      // tool walked through.  Field is optional — only the 3 search
      // tools (fetch_url / social_link / web_search) populate it.
      const results = message.payload?.results || [];
      for (const r of results) {
        const existing = chatState.activeToolCalls.find(t => t.id === r.id);
        if (existing) {
          existing.status = r.ok ? 'ok' : 'error';
          existing.output = r.output;
          if (Number.isFinite(r.durationMs)) existing.durationMs = r.durationMs;
          // Why a call did not run (not permitted, already done, budget used up): the pill says so.
          if (!r.ok && typeof r.errorCode === 'string') existing.errorCode = r.errorCode;
          if (Array.isArray(r.evidenceTrail) && r.evidenceTrail.length > 0) {
            existing.evidenceTrail = r.evidenceTrail;
          }
        }
      }
      // Clear completed calls after a short delay so user sees the checkmarks
      setTimeout(() => {
        if (chatState.activeTurn !== turn) return;
        chatState.activeToolCalls = chatState.activeToolCalls.filter(t => t.status === 'running');
        if (viewingChat(chatId)) bgRender();
      }, 1800);
      if (visibleChat) bgRender();
    }
  };
}
