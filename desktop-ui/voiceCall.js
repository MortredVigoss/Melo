// Live voice call on the desktop page (plan A, 2026-11-16,
// docs/realtime-voice-plan-20261116.md). The native shell owns the microphone,
// the recognizer and playback — the engine shared with the iPhone
// (ios/Melo/VoiceCall.swift through desktop-app/VoiceCallBridge.swift, events
// arrive as `melo-voice-call`). This module runs the conversation: a finished
// utterance becomes a voice turn, a supplement to the running reply or a stop;
// a finished reply is planned locally for explicit system voices or by the server
// (/api/voice-call/speech-plan) and read sentence by sentence in the Agent's voice (/api/voice-call/speech →
// callPlay) or by the system voice (callSpeak). Approvals stay on screen.
import { t, ui } from './i18n.js';
import { VOICE_TURN, voiceCallSpeech, voiceCallPhrase, voiceTurnLanguage, isVoiceStopPhrase, voiceCallTiming } from '../shared/agent/voiceTurn.js';

const LIVE_PHASES = ['starting', 'listening', 'hearing', 'speaking'];
export const voiceCallActive = state => LIVE_PHASES.includes(state?.phase);
export const voiceCallSupported = (env = globalThis) => Boolean(env.webkit?.messageHandlers?.meloVoice);
export const VOICE_CALL_ENDPOINTS = Object.freeze([600, 800, 1200]);
const LINE_LIMIT = 6;
// The native engine reports its first state at once; silence means a shell built before calls existed.
const START_TIMEOUT_MS = 5000;

const idleState = () => ({ sessionID: '', phase: 'idle', partial: '', muted: false, echoCancellation: true, onDevice: false, replying: false, lines: [], error: '', notice: '' });

/**
 * @param {object} options
 * @param {() => string} options.getContext   view | project | chat | Agent; a change hangs up
 * @param {() => string|null} options.getChatId
 * @param {() => string} options.getAgentId   the replying Agent (its voice reads the reply)
 * @param {() => boolean} options.isReplying  a reply is running in this chat
 * @param {(text: string, observer: object, chatId: string|null) => Promise<unknown>} options.sendTurn
 *        chatId null: the call started on the overview or the new-chat page; this turn creates the chat
 *        and the controller hands it to adoptChat()
 * @param {(text: string) => Promise<unknown>} options.sendSupplement
 * @param {() => void} options.stopReply
 * @param {() => void} options.stopOtherAudio read-aloud and dictation stop before the microphone opens
 * @param {(body: object, signal: AbortSignal) => Promise<any>} options.requestSpeechPlan POST /api/voice-call/speech-plan
 * @param {(body: object, signal: AbortSignal) => Promise<any>} options.requestSpeech POST /api/voice-call/speech
 * @param {() => { endpointMs?: number, language?: string, engine?: string, systemVoice?: string }} options.readSettings
 * @param {(state: object) => void} options.onChange
 */
export function createVoiceCall({ env = globalThis, getContext, getChatId, getAgentId, isReplying, sendTurn, sendSupplement, stopReply, stopOtherAudio, requestSpeechPlan, requestSpeech, readSettings, onChange }) {
  let state = idleState();
  let owner = '';
  let chatId = null;
  let speech = null;
  let clipNumber = 0;
  let startTimer = null;
  let answered = false;
  // The turn that is creating the call's chat (a call started without one). Until adoptChat()
  // or the end of that turn, the page change it causes is expected and does not hang up.
  let creating = null;
  let activeTurn = null;
  let turnNumber = 0;
  let weatherAllowed = false;
  let approvalPending = false;
  let lastUtterance = 0;
  const setTimer = (work, ms) => (env.setTimeout || globalThis.setTimeout)(work, ms);
  const clearTimer = () => { if (startTimer !== null) (env.clearTimeout || globalThis.clearTimeout)(startTimer); startTimer = null; };
  const bridge = () => env.webkit?.messageHandlers?.meloVoice;
  const post = message => { try { bridge()?.postMessage(message); } catch {} };
  const emit = patch => { state = { ...state, ...patch }; onChange(state); };
  const remember = line => emit({ lines: [...state.lines, line].slice(-LINE_LIMIT) });

  function nextClipId() { clipNumber += 1; return `${state.sessionID}:${clipNumber}`; }

  /** Drops the sentences being synthesized or waiting; the native queue is stopped separately. */
  function abortSpeech() {
    speech?.controller.abort();
    speech?.finishClip?.();
    speech = null;
  }

  function sayPhrase(key, language) {
    if (!voiceCallActive(state)) return;
    const text = voiceCallPhrase(key, language);
    const id = nextClipId();
    post({ action: 'callSpeak', sessionID: state.sessionID, id, text });
  }

  function start() {
    if (voiceCallActive(state)) return;
    if (!voiceCallSupported(env)) {
      emit({ ...idleState(), phase: 'failed', error: t('语音通话需要 Melo 桌面版，浏览器里无法使用。') });
      return;
    }
    stopOtherAudio();
    owner = getContext();
    chatId = getChatId();
    const settings = readSettings() || {};
    weatherAllowed = settings.weatherAllowed === true;
    approvalPending = settings.approvalPending === true;
    const id = env.crypto.randomUUID();
    activeTurn = null;
    clipNumber = 0;
    lastUtterance = 0;
    answered = false;
    creating = null;
    state = { ...idleState(), sessionID: id, phase: 'starting' };
    onChange(state);
    post({ action: 'callStart', sessionID: id, busy: isReplying(), weatherAllowed, approvalPending, language: settings.language || 'system', stopPhrases: VOICE_TURN.stopPhrases, ...voiceCallTiming({ endpointMs: settings.endpointMs }) });
    clearTimer();
    startTimer = setTimer(() => {
      startTimer = null;
      if (answered || state.sessionID !== id || state.phase !== 'starting') return;
      post({ action: 'callEnd', sessionID: id });
      emit({ phase: 'failed', error: t('当前安装的 Melo 还不支持语音通话，更新 Melo 后再试。') });
    }, START_TIMEOUT_MS);
  }

  function end() {
    clearTimer();
    creating = null;
    if (!state.sessionID) return;
    const wasLive = voiceCallActive(state);
    abortSpeech();
    if (wasLive) post({ action: 'callEnd', sessionID: state.sessionID });
    emit({ phase: wasLive ? 'ended' : state.phase, partial: '', replying: false });
  }

  function setMuted(muted) {
    if (!voiceCallActive(state)) return;
    post({ action: 'callMute', sessionID: state.sessionID, muted: Boolean(muted) });
  }

  function interrupt() {
    if (!voiceCallActive(state)) return;
    abortSpeech();
    post({ action: 'callInterrupt', sessionID: state.sessionID });
  }

  function setEndpoint(endpointMs) {
    if (!voiceCallActive(state)) return;
    post({ action: 'callTiming', sessionID: state.sessionID, ...voiceCallTiming({ endpointMs }) });
  }

  /** The page changed under the call (another chat, Agent, project or view): hang up.
   *  Not while the call's own first turn is creating its chat — that change is expected. */
  function checkContext() {
    if (!voiceCallActive(state)) return;
    if (!creating && owner !== getContext()) { end(); return; }
    const settings = readSettings();
    const allowed = settings?.weatherAllowed === true;
    const pending = settings?.approvalPending === true;
    if (weatherAllowed !== allowed || approvalPending !== pending) {
      approvalPending = pending;
      weatherAllowed = allowed;
      post({ action: 'callWeatherAccess', sessionID: state.sessionID, allowed, approvalPending });
    }
  }

  /** The first turn of a call started without a chat created this one: the call moves into it.
   *  If the page is not showing that chat any more, the call hangs up. */
  function adoptChat(id, watcher) {
    if (!creating || creating !== watcher || activeTurn !== watcher.turn) return;
    creating = null;
    if (!voiceCallActive(state)) return;
    if (id && chatId === null && getChatId() === id) { chatId = id; owner = getContext(); return; }
    checkContext();
  }

  /** Keep one sentence playing and at most one prepared. Only a native acknowledgement
   * releases the next slot, including when a server clip needs a system-voice retry. */
  async function speakReply(text, turn) {
    if (!voiceCallActive(state) || !text.trim()) return;
    abortSpeech();
    if (turn.toolSpoken || turn.promptSpoken) post({ action: 'callStopPlayback', sessionID: state.sessionID });
    const job = { controller: new AbortController(), id: '', finishClip: null };
    const sessionID = state.sessionID;
    const current = () => speech === job && state.sessionID === sessionID && voiceCallActive(state);
    speech = job;
    const agentId = getAgentId();
    const settings = readSettings() || {};
    const system = ['macos', 'browser'].includes(settings.engine);
    const voice = settings.engine === 'macos' ? settings.systemVoice || '' : '';
    let plan;
    try {
      plan = system ? voiceCallSpeech(text) : await requestSpeechPlan({ text, agentId }, job.controller.signal);
    } catch {
      if (current()) emit({ notice: 'speech-failed' });
      return;
    }
    if (!current() || !plan?.sentences?.length) return;
    remember({ user: false, text: plan.sentences.join(' ') });
    async function prepare(sentence) {
      if (!plan.serverVoice) return null;
      try {
        const result = await requestSpeech({ text: sentence, agentId }, job.controller.signal);
        return result?.ok && result.audio ? result : null;
      } catch { return null; }
    }
    function play(sentence, audio, index) {
      return new Promise(resolve => {
        job.id = nextClipId();
        job.finishClip = resolve;
        const clip = { sessionID, id: job.id, text: sentence, ...(index === 0 ? { answerTurn: turn.id } : {}) };
        if (audio) post({ ...clip, action: 'callPlay', data: audio.audio, mimeType: audio.mimeType });
        else post({ ...clip, action: 'callSpeak', ...(voice ? { voice } : {}) });
      });
    }
    const sentences = plan.sentences;
    let prepared = prepare(sentences[0]);
    for (let index = 0; index < sentences.length; index += 1) {
      const next = index + 1 < sentences.length ? prepare(sentences[index + 1]) : null;
      const audio = await prepared;
      if (!current()) return;
      const result = await play(sentences[index], audio, index);
      if (!current()) return;
      if (audio && result?.type === 'clipFailed' && /解码|数据无效/.test(result.reason || '')) {
        const fallback = await play(sentences[index], null, index);
        if (!current()) return;
        if (fallback?.type === 'clipFailed') emit({ notice: 'speech-failed' });
      } else if (result?.type === 'clipFailed') emit({ notice: 'speech-failed' });
      prepared = next;
    }
    if (current()) speech = null;
  }

  function releaseBusy(turn) {
    if (turn !== activeTurn) return;
    post({ action: 'callBusy', sessionID: state.sessionID, busy: false, turn: turn?.id });
  }

  /** What the call does with the events of a reply it is listening to. */
  function observer(spoken = false, utterance, direct = false) {
    const sessionID = state.sessionID;
    const turn = { id: String(++turnNumber), screenText: false, toolSpoken: false, promptSpoken: false, language: 'zh', spoke: false, settled: false };
    if (speech || (!spoken && activeTurn)) {
      abortSpeech();
      post({ action: 'callStopPlayback', sessionID });
    }
    activeTurn = turn;
    if (!spoken) emit({ replying: true });
    const ownsTurn = () => {
      if (activeTurn !== turn || state.sessionID !== sessionID || !voiceCallActive(state)) return false;
      if (!creating && owner !== getContext()) { end(); return false; }
      return true;
    };
    const mark = stage => post({ action: 'callMark', sessionID, turn: turn.id, stage, ...(utterance ? { utterance } : {}) });
    mark(spoken ? 'voiceTurn' : 'typedTurn');
    post({action:'callBusy',sessionID,busy:true,turn:turn.id,...(direct ? {direct:true} : {})});
    return {
      turn,
      isCurrent: ownsTurn,
      acceptDirect(reply) {
        if (!ownsTurn() || turn.settled || !reply) return;
        turn.spoke = true;
        remember({user:false,text:reply.text});
        mark('firstText'); mark('finalAnswer');
        post({action:'callPlayDirect',sessionID,id:reply.id,turn:turn.id});
      },
      onEvent(event, payload = {}) {
        if (!ownsTurn() || turn.settled) return;
        if (!turn.screenText && (event === 'delta' || event === 'reply_text') && (payload.delta || payload.text)) {
          turn.screenText = true;
          mark('firstText');
        }
        if (event === 'tool_calls_start' && !turn.toolSpoken && !turn.spoke) { turn.toolSpoken = true; sayPhrase('tools', turn.language); }
        else if ((event === 'tool_permission' || event === 'capability_request') && !turn.promptSpoken) { turn.promptSpoken = true; sayPhrase('approval', turn.language); }
        else if (event === 'reply_text' && payload.final === true && !turn.spoke && payload.text?.trim()) { turn.spoke = true; mark('finalAnswer'); speakReply(payload.text, turn); }
      },
      onSettled({ ok = false, aborted = false, error = '' } = {}) {
        if (turn.settled) return;
        turn.settled = true;
        if (!ownsTurn()) return;
        releaseBusy(turn);
        emit({ replying: false, ...(ok || aborted ? {} : { error: String(error || '') }) });
        if (!ok && !aborted && voiceCallActive(state)) sayPhrase('failed', turn.language);
      },
    };
  }

  /** True while a call listens in this chat. */
  function activeFor(id) {
    return voiceCallActive(state) && Boolean(id) && id === chatId;
  }

  /** An observer for any reply in the call's chat (a typed message, a supplement follow-up). */
  function observerFor(id) {
    return activeFor(id) ? observer() : null;
  }

  async function handleUtterance(text, utterance, direct, serviceUnavailable) {
    const language = voiceTurnLanguage(text);
    if (isVoiceStopPhrase(text)) {
      const stopped = activeTurn;
      if (stopped) stopped.settled = true;
      releaseBusy(stopped);
      activeTurn = null;
      abortSpeech();
      post({ action: 'callStopPlayback', sessionID: state.sessionID });
      emit({ replying: false });
      if (isReplying()) { stopReply(); sayPhrase('stopped', language); }
      return;
    }
    remember({ user: true, text });
    if (isReplying()) { await sendSupplement(text); return; }
    if (creating || state.replying) { emit({ error: t('这句话没有发出去，请再说一次。') }); return; }
    // A new question replaces whatever is left of the previous answer.
    abortSpeech();
    post({ action: 'callStopPlayback', sessionID: state.sessionID });
    const watcher = observer(true, utterance, Boolean(direct));
    watcher.turn.language = language;
    // A new turn: last answer's "could not be read" note no longer applies.
    emit({ replying: true, error: serviceUnavailable ? t('语音服务未能回答，本轮已交给当前 Agent。') : '', ...(state.notice === 'speech-failed' ? { notice: '' } : {}) });
    // A call without a chat yet: this turn creates it (a later sentence during creation does not).
    if (chatId === null) creating = watcher;
    try {
      await sendTurn(text, watcher, chatId, direct);
    } catch (error) {
      watcher.onSettled({ ok: false, error: error?.message || '' });
    }
    // The send was refused before it started (another reply, an Agent switch): nothing will settle it.
    if (!watcher.turn.settled) watcher.onSettled({ ok: false, error: t('这句话没有发出去，请再说一次。') });
    // No chat was adopted (the send was refused or creating the chat failed): look at the page again.
    if (creating === watcher) { creating = null; checkContext(); }
  }

  function receive(detail = {}) {
    if (!detail.sessionID || detail.sessionID !== state.sessionID || !voiceCallActive(state)) return;
    answered = true;
    clearTimer();
    if (voiceCallActive(state) && !creating && owner !== getContext()) { end(); return; }
    switch (detail.type) {
      case 'state': {
        const phase = String(detail.phase || state.phase);
        if (['ended', 'failed'].includes(phase)) abortSpeech();
        emit({ phase, partial: String(detail.partial || ''), muted: Boolean(detail.muted), echoCancellation: detail.echoCancellation !== false,
          onDevice: Boolean(detail.onDevice), notice: String(detail.notice || (state.notice === 'speech-failed' ? state.notice : '')), ...(detail.error ? { error: String(detail.error) } : {}) });
        if (['ended', 'failed'].includes(phase)) emit({ replying: false });
        break;
      }
      case 'utterance':
        if (Number.isSafeInteger(detail.utteranceID)) {
          if (detail.utteranceID <= lastUtterance) return;
          lastUtterance = detail.utteranceID;
        }
        if (voiceCallActive(state) && String(detail.text || '').trim()) handleUtterance(String(detail.text).trim(), detail.utteranceID, detail.directID && detail.directAnswer ? {id:detail.directID,text:detail.directAnswer,weather:detail.weather === true} : undefined, detail.serviceUnavailable === true);
        break;
      case 'bargeIn':
        abortSpeech();
        break;
      case 'clipFailed':
      case 'clipFinished':
        if (speech?.id && detail.id === speech.id) {
          speech.id = '';
          speech.finishClip?.(detail);
        }
        break;
      default:
        break;
    }
  }

  return { start, end, setMuted, interrupt, setEndpoint, checkContext, adoptChat, receive, activeFor, observerFor, get state() { return state; } };
}

/** Composer adapter for native realtime audio. Never submits transcripts or
 * observes ordinary Agent replies; the native session owns both audio directions. */
export function createDirectVoiceCall({ env = globalThis, getContext, stopOtherAudio, readSettings, onChange }) {
  let state = { ...idleState(), mode: 'direct' };
  let owner = '';
  let timer = null;
  const clearTimer = () => { if (timer !== null) (env.clearTimeout || clearTimeout)(timer); timer = null; };
  const emit = patch => { state = { ...state, ...patch }; onChange(state); };
  const post = message => env.webkit?.messageHandlers?.meloVoice?.postMessage(message);
  function start() {
    if (voiceCallActive(state)) return;
    clearTimer();
    if (!voiceCallSupported(env) || env.meloDirectVoiceAvailable !== true) {
      emit({ ...idleState(), mode: 'direct', phase: 'failed', error: t('当前安装的 Melo 还不支持语音通话，更新 Melo 后再试。') });
      return;
    }
    stopOtherAudio();
    owner = getContext();
    const sessionID = env.crypto.randomUUID();
    emit({ ...idleState(), mode: 'direct', sessionID, phase: 'starting' });
    // A native acknowledgement arrives before microphone authorization. The
    // timeout detects an incompatible shell, never an unanswered permission dialog.
    timer = (env.setTimeout || setTimeout)(() => {
      timer = null;
      if (state.sessionID !== sessionID || state.phase !== 'starting') return;
      try { post({ action: 'callEnd', sessionID }); } catch {}
      emit({ phase: 'failed', error: t('当前安装的 Melo 还不支持语音通话，更新 Melo 后再试。') });
    }, START_TIMEOUT_MS);
    try { post({ action: 'callStart', sessionID, direct: true, language: readSettings()?.language || 'system' }); }
    catch { clearTimer(); emit({ phase: 'failed', error: t('当前安装的 Melo 还不支持语音通话，更新 Melo 后再试。') }); }
  }
  function end() {
    clearTimer();
    if (!voiceCallActive(state)) return;
    const sessionID = state.sessionID;
    // Retire the session before posting; synchronous and delayed callbacks are ignored.
    emit({ phase: 'ended', lines: [], partial: '', muted: false, error: '' });
    try { post({ action: 'callEnd', sessionID }); } catch {}
  }
  function receive(detail = {}) {
    if (!voiceCallActive(state) || detail.sessionID !== state.sessionID) return;
    if (owner !== getContext()) { end(); return; }
    // Legacy utterance/delegation/playback events cannot enter the Agent pipeline.
    if (detail.type !== 'state') return;
    if (![...LIVE_PHASES, 'failed', 'ended'].includes(detail.phase)) return;
    clearTimer();
    const lines = Array.isArray(detail.lines) ? detail.lines.slice(-LINE_LIMIT).map(line => ({ user: line.user === true, text: String(line.text || '').slice(-4000) })) : state.lines;
    emit({ phase: detail.phase, muted: detail.muted === true, echoCancellation: detail.echoCancellation !== false,
      error: String(detail.error || ''), lines: voiceCallActive(detail) ? lines : [], partial: '' });
  }
  function setMuted(muted) { if (voiceCallActive(state)) post({ action: 'callMute', sessionID: state.sessionID, muted: Boolean(muted) }); }
  function interrupt() { if (voiceCallActive(state)) post({ action: 'callInterrupt', sessionID: state.sessionID }); }
  function checkContext() { if (voiceCallActive(state) && owner !== getContext()) end(); }
  // Compatibility with ordinary chat orchestration: direct calls own no Agent
  // turns, create no chats, and never replace the user's normal message observer.
  return { start, end, receive, setMuted, interrupt, checkContext,
    activeFor: () => false, observerFor: () => null, adoptChat: () => {}, setEndpoint: () => {},
    get state() { return state; } };
}

// ── View ─────────────────────────────────────────────────────────────────────

export function voiceCallLabel(state) {
  if (voiceCallActive(state)) return t('挂断语音通话');
  return t('实时语音通话 · 独立配置语音 API');
}

/** The composer's call toggle (2026-11-16 redesign, option A): a labelled pill beside dictation,
 *  on every page with a composer. The live call shows a pulsing dot and "Hang up". */
export function renderVoiceCallToggle(state, escapeHtml, { disabled = false, icon = '', liveIcon = '' } = {}) {
  const live = voiceCallActive(state);
  const label = voiceCallLabel(state);
  return ui`<button type="button" class="voice-call-toggle ${live ? 'is-live' : ''}" data-action="toggle-voice-call"
    ${disabled ? 'disabled' : ''} aria-pressed="${live}" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">
    ${live ? ui`<span class="voice-call-dot" aria-hidden="true"></span><span class="toolbar-icon">${liveIcon}</span>` : ui`<span class="toolbar-icon">${icon}</span>`}
    <span class="voice-call-toggle-label">${live ? t('挂断') : t('通话')}</span>
  </button>`;
}

function phaseLabel(state) {
  if (state.phase === 'starting') return t('正在接通…');
  if (state.phase === 'hearing') return t('正在听你说');
  if (state.phase === 'speaking') return state.echoCancellation ? t('Melo 正在说 · 直接开口可以打断') : t('Melo 正在说 · 点「打断」可以插话');
  if (state.phase === 'listening') return state.muted ? t('已静音') : state.replying ? t('正在思考…') : t('在听，请说');
  if (state.phase === 'failed') return t('通话已结束');
  return t('语音通话');
}

export function renderVoiceCall(state, escapeHtml, { endpointMs = 800 } = {}) {
  const live = voiceCallActive(state);
  if (!live && !(state.phase === 'failed' && state.error)) return '';
  const lines = state.lines.slice(-2).map(line => ui`<div class="voice-call-line ${line.user ? 'is-user' : ''}"><span>${line.user ? t('你') : 'Melo'}</span>${escapeHtml(line.text)}</div>`).join('');
  const endpointChoices = VOICE_CALL_ENDPOINTS.map((value, index) => ui`<option value="${value}" ${value === endpointMs ? 'selected' : ''}>${[t('较快'), t('标准'), t('较慢')][index]}</option>`).join('');
  // Hang-up lives on the composer's call toggle (it reads "Hang up" during a call), not here too.
  return ui`<div class="voice-preview voice-call" role="status" aria-live="polite">
    <div class="voice-preview-title"><span class="voice-call-status">${live ? ui`<span class="voice-call-dot" aria-hidden="true"></span>` : ''}${escapeHtml(phaseLabel(state))}</span>
      ${live ? ui`<span class="voice-call-actions">
        ${state.phase === 'speaking' ? ui`<button type="button" class="ghost-button" data-action="interrupt-voice-call">打断</button>` : ''}
        <button type="button" class="ghost-button" data-action="mute-voice-call" aria-pressed="${state.muted}">${state.muted ? t('取消静音') : t('静音')}</button>
        ${state.mode === 'direct' ? '' : ui`<label class="voice-call-endpoint">${t('说完后等待')}<select data-voice-call-endpoint aria-label="${escapeHtml(t('说完后等待'))}">${endpointChoices}</select></label>`}
      </span>` : ''}</div>
    ${state.partial ? ui`<div class="voice-preview-body">${escapeHtml(state.partial)}</div>` : ''}
    ${lines ? ui`<div class="voice-call-lines">${lines}</div>` : ''}
    ${state.error ? ui`<div class="voice-call-error">${escapeHtml(state.error)}</div>` : ''}
    ${live && state.notice === 'half-duplex' ? ui`<small>${t('没有回声消除：Melo 说话时不会被打断，可以点「打断」。')}</small>` : ''}
    ${live && state.notice === 'speech-failed' ? ui`<small>${t('这次回答没能读出来，内容在聊天里。')}</small>` : ''}
    ${state.mode === 'direct' ? ui`<button type="button" class="ghost-button" data-action="configure-voice-call">配置语音 API</button>` : ''}
    ${live ? ui`<small>${state.mode === 'direct' ? t('麦克风直接连接语音模型，字幕仅在本次通话中显示。') : t('通话中说的话会作为消息发出；需要确认的操作请在屏幕上点；系统语音识别可能需要联网。')}</small>` : ''}
  </div>`;
}
