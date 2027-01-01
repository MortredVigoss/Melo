// This fixture asserts Chinese copy explicitly; production defaults follow the device.
import { setLanguage as setFixtureLanguage } from '../../i18n.js';
setFixtureLanguage('zh-CN');
import test from 'node:test';
import { consumeImageTask, restoreImageTask } from '../../imageControls.js';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createActionRegistry } from '../registry.js';

// Architecture plan P2c: the chat feature owns its state (composer draft,
// attachments, voice ids, retry identity, supplements, the running reply and
// the thread viewport), reads page data only through its narrow context,
// sends through ./api.js and is driven through the action registry, the
// listener entry points and the render() hooks exactly as app.js drives it.
// Behaviour versions of the former app.js source tests sendRecovery,
// newChatComposer and the voice half of mediaAttachment.source.
const dom = new JSDOM('<!doctype html><body><div id="app"></div></body>', { pretendToBeVisual: true, url: 'http://127.0.0.1/' });
for (const name of ['document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLFormElement', 'Element', 'FileReader']) globalThis[name] = dom.window[name];
globalThis.window = dom.window;
globalThis.requestAnimationFrame = callback => dom.window.requestAnimationFrame(callback);
globalThis.CSS = { escape: value => String(value).replace(/["\\]/g, '\\$&') };
// The desktop shell's speech bridge (WKWebView): dictation runs through it.
const bridgeMessages = [];
globalThis.webkit = { messageHandlers: { meloVoice: { postMessage: message => bridgeMessages.push(message) } } };
globalThis.meloDirectVoiceAvailable = true;
const { installChatFeature } = await import('./index.js');

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const agent = id => ({ id, name: id === 'main' ? 'Melo' : id });
const message = (id, role, content, extra = {}) => ({ id, role, content, createdAt: '2026-10-19T00:00:00.000Z', ...extra });
const chat = (id, messages = [], extra = {}) => ({ id, title: `Chat ${id}`, continuationKey:'a'.repeat(64), agentId: 'main', mode: 'chat', projectId: null, messages, updatedAt: '2026-10-19T00:00:00.000Z', ...extra });
function page({ chats = [chat('chat-a', [message('q', 'user', 'hi'), message('r', 'assistant', 'hello')]), chat('chat-b', [message('q2', 'user', 'other')])], selected = 'chat-a', marker = '' } = {}) {
  return {
    marker,
    settings: { activeView: 'chat', activeMode: 'chat', selectedChatId: selected, selectedAgentId: 'main', config: { authMode: 'codex', hasCredentials: true, model: 'gpt-5' }, localPreferences: {} },
    profile: { name: 'Me' },
    customize: { agents: [agent('main'), agent('research')], skills: [{ id: 'pdf-maker', name: 'PDF', enabled: true }] },
    projects: [], artifacts: [],
    workspace: { exists: false, entries: [], selectedFile: null, commandTemplates: [] },
    chats, activeChat: chats.find(item => item.id === selected) || null, recents: [],
  };
}
const flush = async (turns = 6) => { for (let i = 0; i < turns; i++) await new Promise(resolve => setImmediate(resolve)); };

// A fake server for the two requests the feature sends with fetch: the SSE
// reply stream (held open until the test writes events or closes it) and the
// supplement post.
function server({ supplementOk = true, supplementStatus } = {}) {
  const encoder = new TextEncoder();
  const streams = [];
  const supplements = [];
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    if (url === '/api/chat/supplement') { supplements.push(body); return new Response('{}', { status: supplementStatus ?? (supplementOk ? 200 : 409) }); }
    assert.ok(url === '/api/chat/send/stream' || url.startsWith('/api/runs/stream?'), url);
    const stream = { url, body, headers:init.headers, controller: null };
    streams.push(stream);
    const readable = new ReadableStream({
      start(controller) { stream.controller = controller; },
      cancel() { stream.cancelled = true; },
    });
    init.signal?.addEventListener('abort', () => stream.controller.error(new DOMException('The operation was aborted.', 'AbortError')));
    return new Response(readable, { headers: { 'content-type': 'text/event-stream' } });
  };
  const current = () => streams.at(-1);
  return {
    streams, supplements,
    // Match the current server's positive completion and continuation policy.
    // Keep send('done', ...) for raw, partial, malformed and legacy receipts.
    complete(payload = {}) { this.send('done', {outcome:'completed', supplementRequiresReview:false, ...payload}); },
    send(event, payload = {}) { current().controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`)); },
    close() { current().controller.close(); },
  };
}

function harness({ bootstrap = page(), responses = {}, overview = false, handleComposerCommand = async () => false, completionSpy } = {}) {
  const calls = [], applied = [], preserved = [], errors = [], cancelled = [], scenes = [], spoken = [], deleted = [];
  let renders = 0, refreshes = 0, refreshError = null;
  const state = { bootstrap, overview, permissions: [], newChat: { agentId: 'main', projectId: null, artifactIds: [], model: null }, modelPickerOpen: true };
  const app = document.querySelector('#app');
  let feature;
  const paint = () => { app.innerHTML = state.overview ? feature.renderComposer() : feature.renderPage(); };
  const context = {
    getBootstrap: () => state.bootstrap,
    setBootstrap: payload => { state.bootstrap = payload; },
    app,
    api: async (path, options = {}) => {
      calls.push([path, options.method || 'GET', options.body]);
      const value = responses[path];
      if (value instanceof Error) throw value;
      if (typeof value === 'function') return value(options);
      if (path === '/api/chats' && value && !Object.hasOwn(value, 'createdChatId')) {
        return structuredClone({...value,createdChatId:value.activeChat.id});
      }
      return structuredClone(value ?? state.bootstrap);
    },
    render: () => { renders++; paint(); },
    bgRender: () => { renders++; paint(); },
    notify: ({text}) => errors.push(text),
    // Like app.js: new page data lets a live call check that its page is still there.
    applyBootstrap: payload => { applied.push(payload); state.bootstrap = payload; feature.checkVoiceCallContext(); },
    applyBootstrapPreservingDrafts: payload => { preserved.push(payload); state.bootstrap = payload; feature.checkVoiceCallContext(); },
    refreshBootstrap: async () => { refreshes++; if (refreshError) throw refreshError; },
    activeChat: () => state.bootstrap?.activeChat || null,
    isOverview: () => state.overview,
    leaveOverview: () => { state.overview = false; },
    newChatSelection: () => state.newChat,
    selectNewChatAgent: agentId => { state.newChat = { ...state.newChat, agentId }; },
    setNewChatReasoning: reasoning => { state.newChat = { ...state.newChat, reasoning }; },
    homeNext: () => state.homeNext || {},
    activeChatAgentProfile: () => agent('main'),
    allChatAgentProfiles: () => state.bootstrap.customize.agents,
    composerTeamPlan: () => null,
    modelPicker: () => ({ open: state.modelPickerOpen, saving: false }),
    closeModelPicker: () => { state.modelPickerOpen = false; },
    toolPermissions: () => state.permissions,
    setToolPermissions: list => { state.permissions = list; },
    commandPaletteOpen: () => false,
    voiceLanguage: () => 'zh-CN',
    voiceCallSettings: () => ({ engine: 'auto', systemVoice: '' }),
    handleComposerCommand,
    handleSpeakMessage: async trigger => { spoken.push(trigger.dataset.messageId); },
    handleDeleteChat: async chatId => { deleted.push(chatId); },
    speakingState: () => ({ messageId: null, loadingId: null }),
    stopCurrentTts: () => { spoken.push('stop'); },
    _isTtsActive: () => false, _streamTtsStart: async () => {}, _streamTtsPushChunk: () => {}, setStreamTtsBuffer: () => {},
    _streamTtsOnToolCall: () => {}, _streamTtsReset: () => {}, _streamTtsFlush: async () => {},
    notifyLocalCompletion: () => {},
    shouldSendOnEnter: event => event.key === 'Enter' && !event.shiftKey && !event.isComposing,
    extractTextUrls: text => [text],
    promoteTextUrlsToAttachments: () => [],
    renderExecutionPanel: () => '',
    receiveExecutionScene: scene => scenes.push(scene),
    liveSceneFor: () => null,
    cancelLiveScene: (runId, options) => cancelled.push([runId, options]),
    renderSceneReplay: () => '',
    selectedMessagePresentation: item => item,
    renderMessageRefs: () => '',
    renderTextBlock: value => `<p>${escapeHtml(value)}</p>`,
    renderWorkspaceExplorer: () => '',
    renderTtsVoicePanel: () => '',
    modelOptionsForAuthMode: () => [],
    captureThreadAnchor: () => null,
    restoreThreadAnchor: () => false,
    escapeHtml,
    truncate: (value = '', max = 180) => (value.length > max ? `${value.slice(0, max - 1)}…` : value),
    icon: new Proxy({}, { get: () => '' }),
  };
  if (completionSpy) context.notifyLocalCompletion = completionSpy;
  feature = installChatFeature(context);
  const actions = createActionRegistry('action');
  actions.register(feature.actions, 'chat');
  const forms = createActionRegistry('form');
  forms.register(feature.forms, 'chat');
  paint();
  return {
    feature, actions, forms, context, state, calls, applied, preserved, errors, cancelled, scenes, spoken, deleted,
    chat: () => feature.getState(),
    renders: () => renders, refreshes: () => refreshes,
    failRefresh: error => { refreshError = error; },
    view: chatId => { state.bootstrap = { ...state.bootstrap, activeChat: state.bootstrap.chats.find(item => item.id === chatId), settings: { ...state.bootstrap.settings, selectedChatId: chatId } }; paint(); },
    send: () => forms.dispatch('composer', { form: app.querySelector('form[data-form=composer]'), event: null }),
    click: (action, html) => {
      const host = document.createElement('div');
      host.innerHTML = html || `<button data-action="${action}"></button>`;
      return actions.dispatch(action, { action, trigger: host.firstElementChild, event: null });
    },
  };
}

test('the chat feature takes a narrow context (no uiState) and starts from its own state', async () => {
  const h = harness();
  assert.throws(() => installChatFeature({ ...h.context, uiState: {} }), /not uiState/);
  const { setBootstrap, toolPermissions, ...rest } = h.context;
  assert.throws(() => installChatFeature(rest), /missing context setBootstrap, toolPermissions/);
  const first = harness();
  first.chat().composer = 'draft';
  await first.click('toggle-composer-attachment-menu');
  const firstState = first.chat();
  assert.equal(firstState.composerAttachmentMenuOpen, true);
  const second = harness();
  assert.notEqual(second.chat(), firstState, 'every install starts from its own state object');
  assert.equal(second.chat().composer, '');
  assert.equal(second.chat().composerAttachmentMenuOpen, false);
});

test('registry: chat actions and the composer form are registered once; cross-page navigation stays in app.js', async () => {
  const h = harness();
  assert.deepEqual(Object.keys(h.feature.actions).sort(), [
    'add-link-attachment', 'cancel-voice-input', 'close-code-inspector', 'configure-voice-call', 'delete-active-chat', 'extend-choice', 'interrupt-voice-call', 'jump-to-topic', 'mute-voice-call', 'pick-composer-attachment', 'pick-reasoning-level', 'pick-slash-skill',
    'recover-chat-draft', 'remove-composer-attachment', 'restart-interrupted-send', 'run-chat-team', 'save-video-knowledge', 'scroll-thread-to-bottom',
    'select-chat-agent', 'send-choice', 'speak-message', 'stop-chat-command', 'stop-send', 'thread-load-earlier', 'toggle-agent-selector', 'toggle-code-inspector', 'toggle-composer-attachment-menu',
    'toggle-voice-call', 'toggle-voice-input',
  ]);
  assert.deepEqual(Object.keys(h.feature.forms), ['composer']);
  for (const name of ['open-chat', 'new-chat', 'select-agent-profile', 'select-project', 'toggle-model-picker']) {
    assert.equal(h.actions.has(name), false, `${name} stays in app.js`);
  }
  // Agent picker: toggle, choose for this chat, Escape closes.
  await h.click('toggle-agent-selector');
  assert.equal(h.chat().agentSelectorOpen, true);
  assert.ok(document.querySelector('#agent-selector-panel') === null, 'the dropdown is rendered by app.js next to the shell');
  assert.match(h.feature.renderAgentSelectorDropdown(), /data-action="select-chat-agent"/);
  await h.click('select-chat-agent', '<button data-action="select-chat-agent" data-agent-id="research"></button>');
  assert.deepEqual(h.calls.at(-1), ['/api/chats/update', 'POST', { chatId: 'chat-a', patch: { agentId: 'research' } }]);
  assert.equal(h.preserved.length, 1, 'the running drafts survive the Agent switch');
  assert.equal(h.chat().agentSelectorOpen, false);
  assert.equal(h.chat().agentSelectionSaving, false);
  await h.click('toggle-agent-selector');
  const escape = new dom.window.KeyboardEvent('keydown', { key: 'Escape' });
  assert.equal(h.feature.handleAgentSelectorKeydown(escape, document.body), true);
  assert.equal(h.chat().agentSelectorOpen, false);
  assert.equal(h.feature.handleAgentSelectorKeydown(escape, document.body), false, 'closed: not handled');
  // Attachment menu: toggle, outside click closes without a render of its own.
  await h.click('toggle-composer-attachment-menu');
  assert.ok(document.querySelector('.composer-attachment-menu'));
  assert.equal(h.feature.closeAttachmentMenuOnOutsideClick({ target: document.querySelector('.composer-bottom-left') }), false);
  assert.equal(h.feature.closeAttachmentMenuOnOutsideClick({ target: document.body }), true);
  assert.equal(h.chat().composerAttachmentMenuOpen, false);
  // Message actions reach the TTS and chat lifecycle helpers that stay in app.js.
  await h.click('speak-message', '<button data-action="speak-message" data-message-id="r"></button>');
  await h.click('delete-active-chat');
  assert.deepEqual(h.spoken, ['r']);
  assert.deepEqual(h.deleted, ['chat-a']);
  // On the overview the choice is the next new chat's Agent (a fresh install:
  // the context is bound once per install).
  const home = harness({ overview: true });
  await home.click('select-chat-agent', '<button data-action="select-chat-agent" data-agent-id="research"></button>');
  assert.equal(home.state.newChat.agentId, 'research');
  assert.deepEqual(home.calls, []);
});

test('send pipeline: optimistic message, streamed deltas patch the bubble in place, done applies the returned page', async () => {
  const sse = server();
  const h = harness();
  h.chat().composer = 'hello there';
  const sending = h.send();
  await flush();
  assert.equal(sse.streams.length, 1);
  const body = sse.streams[0].body;
  assert.equal(body.chatId, 'chat-a');
  assert.equal(body.content, 'hello there');
  assert.equal(body.mode, 'chat');
  assert.ok(body.requestId);
  assert.equal(h.chat().composer, '', 'the draft leaves the composer when it is sent');
  assert.equal(h.chat().sending, true);
  assert.equal(h.state.modelPickerOpen, false, 'sending closes the model picker');
  assert.equal(h.state.bootstrap.activeChat.messages.at(-1).content, 'hello there', 'optimistic user message');
  assert.equal(h.feature.isSending(), true);
  assert.match(h.feature.thinkingLabel(), /^正在提交/);
  sse.send('started', { requestId: body.requestId, runId: 'run-1' });
  sse.send('delta', { delta: 'Hel' });
  await flush();
  const bubble = () => document.querySelector('.message-list .message.assistant.is-streaming .message-bubble');
  assert.equal(bubble().textContent.trim(), 'Hel');
  const rendersAfterFirstDelta = h.renders();
  const article = document.querySelector('.message.assistant.is-streaming');
  sse.send('delta', { delta: 'lo' });
  sse.send('delta', { delta: ' world' });
  await flush();
  assert.equal(bubble().textContent.trim(), 'Hello world');
  assert.equal(h.renders(), rendersAfterFirstDelta, 'later deltas patch the bubble without a full render');
  assert.equal(document.querySelector('.message.assistant.is-streaming'), article, 'same DOM node');
  sse.send('delta', { text: '' });
  sse.send('delta', { text: 'A' });
  await flush();
  assert.equal(bubble().textContent.trim(), 'Hello world', 'a revision never rolls the visible draft back');
  sse.send('reply_text', { final: true, text: 'Short.' });
  await flush();
  assert.equal(bubble().textContent.trim(), 'Short.', 'final text is shown even while the done event is held');
  sse.send('delta', { text: 'late stale draft' });
  await flush();
  assert.equal(bubble().textContent.trim(), 'Short.');
  const finished = page({ marker: 'after', chats: [chat('chat-a', [message('q', 'user', 'hi'), message('r', 'assistant', 'hello'), message('u', 'user', 'hello there'), message('a', 'assistant', 'Short.')]), chat('chat-b')] });
  sse.send('done', { requestId: body.requestId, bootstrap: finished });
  sse.close();
  await sending;
  assert.equal(h.applied.at(-1).marker, 'after');
  assert.equal(h.chat().sending, false);
  assert.equal(h.chat().streamingChatId, null);
  assert.equal(h.chat().composerRetry, null);
  assert.equal(document.querySelector('.is-streaming'), null);
  assert.equal(document.querySelectorAll('.message-list article.message').length, 4);
});

test('streamed deltas with a source marker keep ONE source strip under the bubble', async () => {
  const sse = server();
  const h = harness();
  h.chat().composer = 'what does the page say';
  const sending = h.send();
  await flush();
  const body = sse.streams[0].body;
  sse.send('started', { requestId: body.requestId, runId: 'run-1' });
  const strips = () => document.querySelectorAll('.message.assistant.is-streaming .source-citation-strip').length;
  sse.send('delta', { delta: 'The page says so. [source: https://example.test/a]' });
  await flush();
  assert.equal(strips(), 1, 'the strip appears with the first marker');
  const rendersAfterFirstDelta = h.renders();
  // Each later delta re-renders the strip; before the fix each one appended another.
  for (const delta of [' More', ' text', ' arrives', ' here.']) {
    sse.send('delta', { delta });
    await flush();
    assert.equal(strips(), 1, `still one strip after "${delta}"`);
  }
  assert.equal(h.renders(), rendersAfterFirstDelta, 'all of this happened on the in-place path, without a full render');
  sse.send('delta', { delta: ' [source: https://example.test/b]' });
  await flush();
  assert.equal(strips(), 1, 'a second source goes into the same strip');
  assert.equal(document.querySelectorAll('.message.assistant.is-streaming .source-citation-card').length, 2, 'both sources are shown, once each');
  sse.send('done', { requestId: body.requestId, bootstrap: page({ chats: [chat('chat-a', [message('q', 'user', 'hi'), message('r', 'assistant', 'hello')]), chat('chat-b')] }) });
  sse.close();
  await sending;
});

test('done with unusedSupplements sends them as the next message of the same chat', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sse = server();
  const h = harness();
  h.chat().composer = 'write a summary';
  const sending = h.send();
  await flush();
  // Typed while the reply runs, in the same chat: a supplement, not a new message.
  h.chat().composer = 'also mention costs';
  await h.send();
  assert.match(sse.supplements[0].supplementId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(sse.supplements, [{ chatId: 'chat-a', content: 'also mention costs',
    requestId:sse.streams[0].body.requestId, supplementId:sse.supplements[0].supplementId }]);
  assert.equal(h.chat().composer, '');
  assert.deepEqual(h.chat().supplementsSent, ['also mention costs']);
  assert.match(document.querySelector('.run-steps-note').textContent, /补充已送达.*also mention costs/);
  sse.send('done', { outcome:'completed', supplementRequiresReview:false, unusedSupplements: ['also mention costs'] });
  sse.close();
  await sending;
  assert.equal(h.refreshes(), 1, 'no page data in done: reload quietly');
  assert.deepEqual(h.chat().supplementsSent, []);
  assert.equal(sse.streams.length, 1);
  t.mock.timers.tick(0);
  await flush();
  assert.equal(sse.streams.length, 2, 'the unused supplement goes out as the next message');
  assert.equal(sse.streams[1].body.chatId, 'chat-a');
  assert.equal(sse.streams[1].body.content, 'also mention costs');
  assert.notEqual(sse.streams[1].body.requestId, sse.streams[0].body.requestId);
  sse.send('done', {});
  sse.close();
  await flush();
  assert.equal(h.chat().sending, false);
});

test('stop aborts the stream, finishes the live scene locally, reloads and silences TTS', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sse = server();
  const h = harness();
  h.chat().composer = 'long task';
  const sending = h.send();
  await flush();
  sse.send('started', { requestId: sse.streams[0].body.requestId, runId: 'run-9' });
  sse.send('delta', { delta: 'Work' });
  await flush();
  await h.click('stop-send');
  await sending;
  assert.deepEqual(h.cancelled, [['run-9', { chatId: 'chat-a' }]]);
  assert.equal(h.refreshes(), 1);
  assert.deepEqual(h.calls[0], ['/api/runs/stop', 'POST', { chatId: 'chat-a', requestId: sse.streams[0].body.requestId }], 'the service that owns the run is told');
  assert.deepEqual(h.calls.slice(1).map(([path]) => path), ['/api/tts/queue-clear', '/api/tts/speak-stop']);
  assert.deepEqual(h.errors, [], 'a stop is not an error');
  assert.equal(h.chat().composer, '', 'a stopped send keeps the draft cleared');
  assert.equal(h.chat().sending, false);
  assert.equal(h.chat().sendAbortController, null);
  t.mock.timers.tick(800);
  t.mock.timers.tick(1700);
  await flush();
  assert.equal(h.refreshes(), 3, 'scenes and the tool-trace message are re-read twice after the stop');
  await h.click('stop-send');
  assert.equal(h.cancelled.length, 1, 'nothing running: stop is a no-op');
});

test('a stopped or failed turn returns its supplements to the composer instead of dropping them', async () => {
  const sse = server();
  const h = harness();
  h.chat().composer = 'first';
  const sending = h.send();
  await flush();
  h.chat().composer = 'and second';
  await h.send();
  h.chat().composer = 'still typing';
  sse.send('error', { code: 'MODEL_ERROR', message: 'upstream failed' });
  await sending;
  assert.equal(h.chat().composer, 'still typing', 'do not overwrite the newer draft');
  await h.click('recover-chat-draft');
  assert.equal(h.chat().composer, 'first');
  assert.equal(h.chat().composerRetry.requestId, sse.streams[0].body.requestId);
  await h.click('recover-chat-draft');
  assert.equal(h.chat().composer, 'and second');
  await h.click('recover-chat-draft');
  assert.equal(h.chat().composer, 'still typing');
  assert.equal(h.errors.length, 1);
  assert.deepEqual(h.chat().recoveredDrafts.map(d => d.composer), ['first','and second']);
  assert.equal(h.chat().composerRetry, null);
  assert.equal(h.chat().recoveredDrafts[1].pendingNotes[0].id, sse.supplements[0].supplementId);
  assert.equal(sse.streams.length, 1, 'cycling does not send either draft');
});

test('a failed send restores the draft and attachments, keeps the retry identity for that chat only', async () => {
  const sse = server();
  const h = harness();
  const attachment = { id: 'img', kind: 'image', url: 'data:image/png;base64,AAAA', title: 'a.png' };
  Object.assign(h.chat(), { composer: 'deploy it', composerAttachments: [attachment] });
  const sending = h.send();
  await flush();
  sse.send('error', { code: 'REQUEST_INTERRUPTED', runId: 'run-1' });
  await sending;
  assert.equal(h.chat().composer, 'deploy it');
  assert.deepEqual(h.chat().composerAttachments, [attachment]);
  assert.equal(h.chat().composerRetry.chatId, 'chat-a');
  assert.equal(h.chat().composerRetry.interrupted, true);
  assert.equal(h.errors.length, 1);
  assert.ok(document.querySelector('[data-action="restart-interrupted-send"]'), 'the interrupted banner shows in the chat that failed');
  // Draft isolation per chat: the banner and the retry identity belong to chat A.
  h.view('chat-b');
  assert.equal(document.querySelector('[data-action="restart-interrupted-send"]'), null);
  assert.equal(h.chat().composer, '');
  assert.deepEqual(h.chat().composerAttachments, []);
  h.chat().composer = 'deploy it'; // The same text deliberately typed again in B.
  const resend = h.send();
  await flush();
  assert.equal(sse.streams[1].body.chatId, 'chat-b');
  assert.notEqual(sse.streams[1].body.requestId, sse.streams[0].body.requestId, 'the same text in another chat is a new request');
  sse.send('done', {});
  sse.close();
  await resend;
});

test('restart-interrupted-send drops the retry identity and sends the draft as a new request', async () => {
  const sse = server();
  const h = harness();
  h.chat().composer = 'retry me';
  const first = h.send();
  await flush();
  sse.send('error', { code: 'REQUEST_INTERRUPTED' });
  await first;
  const again = h.click('restart-interrupted-send');
  await flush();
  assert.equal(sse.streams.length, 2);
  assert.equal(sse.streams[1].body.content, 'retry me');
  assert.notEqual(sse.streams[1].body.requestId, sse.streams[0].body.requestId);
  sse.send('done', {});
  sse.close();
  await again;
});

test('parallel tool permissions stay independently answerable', async () => {
  const sse = server();
  const h = harness();
  h.chat().composer = 'make a pdf';
  const sending = h.send();
  await flush();
  for (const requestId of ['one', 'two', 'two']) sse.send('tool_permission', { requestId, toolId: 'pdf', args: {} });
  sse.send('tool_permission', { requestId: 'file-1', kind: 'file_safety', operation: 'delete', path: '/tmp/x' });
  await flush();
  assert.deepEqual(h.state.permissions.map(p => [p.kind, p.requestId]), [['tool', 'one'], ['tool', 'two'], ['file_safety', 'file-1']]);
  assert.deepEqual(h.state.permissions[2].payload, { requestId: 'file-1', kind: 'file_safety', path: '/tmp/x' });
  assert.equal(h.feature.thinkingLabel().startsWith('等待你的确认'), true);
  sse.send('done', {});
  sse.close();
  await sending;
  assert.deepEqual(h.state.permissions, [], 'the queue empties when the turn ends');
});

test('capability requests join the permission queue and leave it when closed or when the turn ends', async () => {
  const sse = server();
  const h = harness();
  h.chat().composer = 'build it';
  const sending = h.send();
  await flush();
  sse.send('capability_request', { requestId: 'cap-1', decision: 'elevate-beyond-parent', agentId: 'builder', capabilities: ['writeFiles'], options: [{ id: 'run' }, { id: 'project' }, { id: 'deny' }] });
  sse.send('capability_request', { requestId: 'cap-2', decision: 'enable-own', agentId: 'main', capabilities: ['runCommands'], options: [{ id: 'run' }, { id: 'always' }, { id: 'deny' }] });
  sse.send('tool_permission', { requestId: 'tool-1', toolId: 'bash', args: {} });
  await flush();
  assert.deepEqual(h.state.permissions.map(p => [p.kind, p.requestId]), [['capability', 'cap-1'], ['capability', 'cap-2'], ['tool', 'tool-1']]);
  assert.equal(h.feature.thinkingLabel().startsWith('等待你的确认'), true);
  sse.send('capability_request_closed', { requestId: 'cap-1', reason: 'timeout' });
  await flush();
  assert.deepEqual(h.state.permissions.map(p => p.requestId), ['cap-2', 'tool-1']);
  sse.send('done', {});
  sse.close();
  await sending;
  assert.deepEqual(h.state.permissions, [], 'open capability prompts end with the turn');
});

test('after a disconnect an unchanged resend reuses the request identity; a send never carries a client-made transcript', async () => {
  const sse = server();
  const h = harness();
  Object.assign(h.chat(), { composer: 'hello', composerAttachments: [{ id: 'audio', kind: 'audio' }] });
  let sending = h.send();
  await flush();
  sse.close();
  await sending;
  assert.match(h.errors[0], /./);
  assert.deepEqual(h.chat().composerAttachments, [{ id: 'audio', kind: 'audio' }], 'the attachment is still there to resend');
  sending = h.send();
  await flush();
  sse.close();
  await sending;
  const [first, second] = sse.streams.map(stream => stream.body);
  assert.equal(first.requestId, second.requestId);
  // 2026-11-14: the composer used to be able to attach a transcript of its own
  // (`extractedMedia`); nothing set it any more since voice input writes text
  // into the composer. Transcripts come from the server's extraction only.
  assert.equal('extractedMedia' in first, false);
  assert.equal('extractedMedia' in second, false);
  assert.deepEqual(first.attachments, second.attachments);
  h.chat().composer = 'changed';
  sending = h.send();
  await flush();
  sse.close();
  await sending;
  assert.notEqual(sse.streams[2].body.requestId, second.requestId);
});

test('a new chat created before a disconnect remains the retry target even when refresh also fails', async () => {
  const sse = server();
  const created = page({ chats: [chat('created-chat')], selected: 'created-chat' });
  const h = harness({ overview: true, bootstrap: page({ chats: [], selected: null }), responses: { '/api/chats': created } });
  h.state.newChat = { agentId: 'research', projectId: 'p1', artifactIds: ['k1'], model: { model: 'gpt-5' } };
  h.chat().composer = 'new topic';
  h.failRefresh(new Error('still offline'));
  let sending = h.send();
  await flush();
  assert.deepEqual(h.calls[0], ['/api/chats', 'POST', { mode: 'chat', projectId: 'p1', agentId: 'research', modelSelection: { model: 'gpt-5' }, contextArtifactIds: ['k1'] }]);
  sse.close();
  await sending;
  assert.equal(h.state.bootstrap.settings.selectedChatId, 'created-chat', 'the failed refresh keeps the created chat');
  sending = h.send();
  await flush();
  sse.close();
  await sending;
  assert.equal(sse.streams[0].body.chatId, 'created-chat');
  assert.equal(sse.streams[1].body.chatId, 'created-chat');
  assert.equal(sse.streams[0].body.requestId, sse.streams[1].body.requestId);
});

test('completed delivery clears the retry identity; a deliberate new message gets a new id', async () => {
  const sse = server();
  const h = harness();
  h.chat().composer = 'hello';
  let sending = h.send();
  await flush();
  sse.close();
  await sending;
  sending = h.send();
  await flush();
  sse.send('done', {});
  sse.close();
  await sending;
  assert.equal(h.chat().composerRetry, null);
  h.chat().composer = 'hello';
  sending = h.send();
  await flush();
  assert.notEqual(sse.streams[1].body.requestId, sse.streams[2].body.requestId);
  sse.send('done', {});
  sse.close();
  await sending;
});

test('draft isolation per chat: a supplement only goes to the chat whose reply is running', async () => {
  const sse = server();
  const h = harness();
  h.chat().composer = 'question for a';
  const sending = h.send();
  await flush();
  h.view('chat-b');
  h.chat().composer = 'meant for b';
  await h.send();
  assert.deepEqual(sse.supplements, [], 'not delivered to the running reply of chat A');
  assert.equal(sse.streams.length, 1, 'and not sent while a reply runs');
  assert.equal(h.chat().composer, 'meant for b', 'the draft stays in the composer');
  h.view('chat-a');
  assert.equal(h.chat().composer, '');
  await h.send();
  assert.deepEqual(sse.supplements, [], 'switching to A never copies or submits text from B');
  h.chat().composer = 'meant for b';
  await h.send();
  assert.ok(sse.supplements[0].supplementId);
  assert.deepEqual(sse.supplements, [{ chatId: 'chat-a', content: 'meant for b',
    requestId:sse.streams[0].body.requestId, supplementId:sse.supplements[0].supplementId }]);
  h.view('chat-b');
  assert.equal(h.chat().composer, 'meant for b', 'B still owns its original draft');
  sse.send('done', {});
  sse.close();
  await sending;
});

test('two submissions in one tick start only one image request', async t => {
  const sse = server(), h = harness();
  t.after(() => consumeImageTask());
  h.chat().composer = 'generate once';
  restoreImageTask({count:3, references:[]});
  const sends = [h.send(),h.send()];
  await flush();
  for (const stream of sse.streams) {
    stream.controller.enqueue(new TextEncoder().encode('event: done\ndata: {}\n\n'));
    stream.controller.close();
  }
  await Promise.all(sends);
  assert.equal(sse.streams.length, 1);
  assert.equal(sse.streams[0].body.imageTask.count, 3);
  assert.equal(sse.supplements.length, 0);
});

test('a failed follow-up keeps any new input and the queued supplement', async t => {
  t.mock.timers.enable({ apis:['setTimeout'] });
  const sse = server(), h = harness();
  h.chat().composer = 'first';
  const sending = h.send();
  await flush();
  sse.complete({unusedSupplements:['unused']}); sse.close(); await sending;
  h.chat().composer = 'different draft';
  t.mock.timers.tick(0); await flush();
  assert.equal(sse.streams[1].body.content, 'unused');
  sse.send('error', {code:'MODEL_ERROR', message:'fixture failed'}); sse.close(); await flush();
  assert.equal(h.chat().composer, 'different draft');
  await h.click('recover-chat-draft');
  assert.equal(h.chat().composer, 'unused');
  assert.equal(h.chat().composerRetry.requestId,sse.streams[1].body.requestId);
  assert.deepEqual(h.chat().composerAttachments,[]);
});

test('a delivered image request never returns to the composer on a failed refresh', async t => {
  const sse = server(), h = harness();
  t.after(() => consumeImageTask());
  h.chat().composer = 'generate';
  restoreImageTask({count:8, inspect:true, references:[]});
  h.failRefresh(new Error('refresh offline'));
  const sending = h.send();
  await flush();
  assert.equal(sse.streams[0].body.imageTask.count, 8);
  h.chat().composer = 'new draft';
  sse.send('done', {}); sse.close();
  await sending;
  assert.equal(h.chat().composer, 'new draft');
  assert.equal(h.chat().composerRetry, null);
  assert.equal(consumeImageTask(), null);
  assert.equal(h.errors.length, 1);
  assert.match(h.errors[0], /已完成.*无需重发/);
  assert.equal(sse.streams.length, 1);
});

test('prepared image retries do not consume commands, attachments or reference settings in the editor', async t => {
  const sse = server();
  let commands = 0;
  const h = harness({ handleComposerCommand: async () => { commands++; return false; } });
  t.after(() => consumeImageTask());
  const file = {id:'photo', kind:'image', url:'data:image/png;base64,AAAA', title:'p.png'};
  const crop = {x:1,y:2,width:50,height:40};
  for (const mode of ['done','error']) {
    h.chat().composer = '/draft';
    h.chat().composerAttachments = [file];
    restoreImageTask({count:8, references:[{attachmentId:file.id, crop}], mask:'mask', maskSourceId:file.id});
    const sending = h.feature.sendMessage({chatId:'chat-a', content:'continue image', imageTask:{retryOf:'existing',count:1}});
    await flush();
    assert.equal(sse.streams.at(-1).body.imageTask.count, 1);
    assert.deepEqual(sse.streams.at(-1).body.attachments, []);
    sse.send(mode, mode === 'error' ? {code:'MODEL_ERROR',message:'fixture failed'} : {});
    sse.close();
    await sending;
    assert.equal(h.chat().composer, '/draft');
    assert.deepEqual(h.chat().composerAttachments, [file]);
    const task = consumeImageTask();
    assert.equal(task.count, 8);
    assert.equal(task.mask, 'mask');
    assert.deepEqual(task.references[0]?.crop, crop);
    assert.equal(commands, 0);
  }
});

test('image options stay in their chat through search, new chats and prepared sends', async () => {
  for (const route of ['search', 'create', 'overview', 'prepared']) {
    const sse = server();
    const h = harness({ responses: { '/api/chats': page({ chats: [chat('new')], selected: 'new' }) } });
    restoreImageTask({ count: 8, inspect: true, references: [] });
    if (route === 'search') { h.feature.prepareThreadNavigation({ autoFollow: false }); h.view('chat-b'); }
    if (route === 'create') { await h.feature.createChat(); h.context.render(); }
    if (route === 'overview') { h.feature.resetComposerForNewChatHome(); h.state.overview = true; h.view(null); }
    h.chat().composer = '画一张图';
    const sending = route === 'prepared' ? h.feature.sendMessage({ chatId: 'chat-b', content: '画一张图' }) : h.send();
    await flush();
    assert.equal(sse.streams.length, 1, route);
    assert.ok(!sse.streams[0].body.imageTask, route);
    sse.send('done', {}); sse.close(); await sending;
    h.state.overview = false; h.state.bootstrap = page(); h.view('chat-a');
    const restored = consumeImageTask();
    assert.equal(restored?.count, 8, route);
    assert.equal(restored.inspect, true, route);
  }
});

test('createChat clears the draft and attachments only after the chat exists', async () => {
  const h = harness({ responses: { '/api/chats': new Error('offline') } });
  Object.assign(h.chat(), { composer: 'draft', composerAttachments: [{ id: 'private-file' }] });
  await assert.rejects(h.feature.createChat(), /offline/);
  assert.equal(h.chat().composerAttachments.length, 1);
  assert.equal(h.chat().composer, 'draft');
  h.context.api = null;
  const ok = harness({ responses: { '/api/chats': page({ marker: 'created', chats:[chat('created')], selected:'created' }) } });
  Object.assign(ok.chat(), { composer: 'draft', composerAttachments: [{ id: 'private-file' }], composerHistoryIndex: 2 });
  await ok.feature.createChat({ projectId: 'p2', mode: 'code', agentId: 'research' });
  assert.deepEqual(ok.calls[0][2], { mode: 'code', projectId: 'p2', agentId: 'research', modelSelection: null, contextArtifactIds: [] });
  assert.equal(ok.applied[0].marker, 'created');
  assert.equal(ok.chat().composer, '');
  assert.deepEqual(ok.chat().composerAttachments, []);
  assert.equal(ok.chat().composerHistoryIndex, -1);
});

test('the new-chat home reset clears the draft, attachments and menus', () => {
  const h = harness();
  Object.assign(h.chat(), { composer: 'draft', composerAttachments: [{ id: 'audio' }], composerAttachmentMenuOpen: true, composerDragActive: true });
  h.feature.resetComposerForNewChatHome();
  assert.equal(h.chat().composer, '');
  assert.deepEqual(h.chat().composerAttachments, []);
  assert.equal(h.chat().composerAttachmentMenuOpen, false);
  assert.equal(h.chat().composerDragActive, false);
  assert.equal(h.chat().voice.status, 'ready', 'the bridge supports dictation, so the mic is ready again');
});

test('dictation inserts into the existing draft and never sends by itself', async () => {
  const sse = server();
  const h = harness();
  h.chat().composer = 'draft';
  bridgeMessages.length = 0;
  await h.click('toggle-voice-input');
  const [{ action, sessionID, language }] = bridgeMessages;
  assert.deepEqual([action, language], ['toggle', 'zh-CN']);
  assert.equal(h.feature.voiceCaptureActive(), true);
  h.feature.handleVoiceBridgeEvent({ sessionID, status: 'listening', recording: true, partial: '你' });
  h.feature.handleVoiceBridgeEvent({ sessionID, status: 'ready', finalText: '你好' });
  assert.equal(h.chat().composer, 'draft\n你好');
  assert.equal(h.feature.voiceCaptureActive(), false);
  assert.equal(sse.streams.length, 0);
  assert.deepEqual(h.spoken, ['stop'], 'starting dictation stops TTS');
});

test('composer listeners: typing opens the slash palette, Enter picks a skill, history and Enter-to-send', async () => {
  const sse = server();
  const h = harness({ bootstrap: { ...page(), settings: { ...page().settings, promptHistory: [{ content: 'older prompt' }] } } });
  const composer = () => document.querySelector('#composer');
  composer().value = '/pd';
  assert.equal(h.feature.handleComposerInput(composer()), true);
  assert.equal(h.chat().composer, '/pd');
  assert.equal(h.chat().slashPalette.open, true);
  assert.equal(h.feature.handleComposerInput(document.createElement('input')), false, 'other inputs fall through');
  const key = (k, extra = {}) => new dom.window.KeyboardEvent('keydown', { key: k, ...extra });
  assert.equal(h.feature.handleComposerKeydown(key('Enter'), composer()), true);
  assert.equal(h.chat().composer, '/pdf-maker ');
  assert.equal(h.chat().slashPalette.open, false);
  h.chat().composer = '';
  const empty = composer();
  empty.value = '';
  assert.equal(h.feature.handleComposerKeydown(key('ArrowUp'), empty), true);
  assert.equal(h.chat().composer, 'older prompt');
  assert.equal(h.feature.handleComposerKeydown(key('a'), composer()), false);
  const pending = h.feature.handleComposerKeydown(key('Enter'), composer());
  assert.equal(typeof pending.then, 'function', 'Enter returns the pending send for the listener to await');
  await flush();
  assert.equal(sse.streams[0].body.content, 'older prompt');
  sse.send('done', {});
  sse.close();
  await pending;
  assert.equal(h.feature.handleComposerKeydown(key('Enter', { shiftKey: true }), composer()), false, 'Shift+Enter is a newline');
});

test('thread: load earlier widens the window of the active chat; jump to latest re-enables auto-follow; tool traces render as records', async () => {
  const many = Array.from({ length: 70 }, (_, i) => message(`m${i}`, i % 2 ? 'assistant' : 'user', `message ${i}`));
  many.push(message('trace', 'assistant', '[工具轨迹] web_search', { kind: 'tool-trace', metadata: { toolTrace: { status: 'cancelled' } } }));
  const h = harness({ bootstrap: page({ chats: [chat('chat-a', many), chat('chat-b')] }) });
  assert.ok(document.querySelector('[data-action="thread-load-earlier"]'));
  const before = document.querySelectorAll('.message-list article.message').length;
  await h.click('thread-load-earlier');
  assert.equal(h.chat().threadWindow['chat-a'], 60);
  assert.equal(document.querySelectorAll('.message-list article.message').length, 71);
  assert.ok(before < 71);
  assert.equal(document.querySelector('[data-action="thread-load-earlier"]'), null);
  h.chat().threadAutoFollow = false;
  await h.click('scroll-thread-to-bottom');
  assert.equal(h.chat().threadAutoFollow, true);
  assert.equal(h.chat().lastKnownScrollTop, 0);
  const trace = document.querySelector('[data-message-id="trace"]');
  assert.ok(trace.classList.contains('is-tool-trace'));
  assert.ok(trace.querySelector('.tool-trace-body'));
  assert.equal(trace.querySelector('[data-action="speak-message"]'), null, 'a tool trace has nothing to read aloud');
  assert.ok(document.querySelector('[data-message-id="m69"] [data-action="speak-message"]'), 'a reply can be read aloud');
});

test('render hooks: thread scroll is restored only when the thread did not change; the composer keeps its scroll for an unchanged draft', () => {
  const sse = server();
  const h = harness();
  h.feature.syncThreadViewport();
  const unchanged = h.feature.captureThreadBeforeRender();
  assert.equal(unchanged.threadContentUnchanged, true);
  assert.equal(unchanged.vizAnchor, null, 'no viz card in this chat: no anchor loop');
  const scroller = document.querySelector('.thread-scroll-region');
  let written = null;
  Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => 0, set: value => { written = value; } });
  h.feature.restoreThreadScrollAfterRender({ ...unchanged, savedThreadScroll: 240 });
  assert.equal(written, 240);
  h.chat().streamingChatId = 'chat-a';
  h.chat().sending = true;
  h.chat().streamingAssistantText = 'growing';
  const changed = h.feature.captureThreadBeforeRender();
  assert.equal(changed.threadContentUnchanged, false, 'a growing reply lets syncThreadViewport scroll');
  written = null;
  h.feature.restoreThreadScrollAfterRender({ ...changed, savedThreadScroll: 240 });
  assert.equal(written, null);
  const composer = document.querySelector('#composer');
  composer.value = 'line';
  let composerTop = null;
  const saved = { value: 'line', top: 37 };
  Object.defineProperty(composer, 'scrollTop', { configurable: true, get: () => 0, set: value => { composerTop = value; } });
  h.feature.restoreComposerAfterRender(saved);
  assert.equal(composerTop, 37);
  composerTop = null;
  h.feature.restoreComposerAfterRender({ value: 'different', top: 37 });
  assert.notEqual(composerTop, 37, 'a changed draft keeps its own scroll');
  assert.equal(sse.streams.length, 0);
});

test('the open conversation gives the bar its name, files and actions, and nothing without one', () => {
  const h = harness();
  h.state.bootstrap.activeChat = { ...h.state.bootstrap.activeChat, title: '<b>名字</b>', projectId: 'p1' };
  h.state.bootstrap.projects = [{ id: 'p1', name: '<i>项目</i>' }];
  h.state.bootstrap.workspace = { selectedFile: { content: '<script>1</script>' } };
  const host = document.createElement('div');
  host.innerHTML = h.feature.renderThreadTitle() + h.feature.renderThreadActions();
  assert.equal(host.querySelector('h1').textContent, '<b>名字</b>');
  assert.equal(host.querySelector('.thread-project').textContent, '<i>项目</i>');
  assert.equal(host.querySelector('.chat-files pre').textContent, '<script>1</script>');
  assert.deepEqual([...host.querySelectorAll('.chat-more [data-action]')].map(node => node.dataset.action), ['delete-active-chat', 'save-chat-as-skill']);
  assert.ok([...host.querySelectorAll('details')].every(node => !node.open));
  h.state.bootstrap.activeChat = null;
  assert.equal(h.feature.renderThreadTitle() + h.feature.renderThreadActions(), '');
});

test('a task-scope card joins the permission queue with its tools and leaves it when the turn ends', async () => {
  const sse = server();
  const h = harness();
  h.chat().composer = 'save the plan';
  const sending = h.send();
  await flush();
  const turnRequestId = sse.streams[0].body.requestId;
  sse.send('tool_permission', { requestId: 'scope-1', kind: 'task_scope', toolIds: ['reminders_create', 'clipboard'], task: 'Save the plan', label: '执行成员', turnRequestId: 't1' });
  await flush();
  assert.deepEqual(h.state.permissions, [], 'an approval from a different turn cannot enter the queue');
  sse.send('tool_permission', { requestId: 'scope-1', kind: 'task_scope', toolIds: ['reminders_create', 'clipboard'], task: 'Save the plan', label: '执行成员', turnRequestId });
  sse.send('tool_permission', { requestId: 'scope-1', kind: 'task_scope', toolIds: ['reminders_create'], task: 'Save the plan', label: '执行成员', turnRequestId });
  await flush();
  assert.deepEqual(h.state.permissions.map(p => [p.kind, p.requestId, p.toolIds]), [['task_scope', 'scope-1', ['reminders_create']]], 'a retransmission replaces only itself');
  assert.equal(h.feature.thinkingLabel().startsWith('等待你的确认'), true);
  sse.send('done', {});
  sse.close();
  await sending;
  assert.deepEqual(h.state.permissions, []);
});

// 2026-11-10 agent audit: a prompt the server stopped waiting for leaves the queue, so the next one can be answered.
test('tool, file and task-scope prompts leave the queue when the server closes them', async () => {
  const sse = server();
  const h = harness();
  h.chat().composer = 'tidy the folder';
  const sending = h.send();
  await flush();
  sse.send('tool_permission', { requestId: 'tool-1', toolId: 'bash', args: {} });
  sse.send('tool_permission', { requestId: 'file-1', kind: 'file_safety', operation: 'delete', path: '/tmp/x' });
  sse.send('tool_permission', { requestId: 'scope-1', kind: 'task_scope', toolIds: ['clipboard'], task: 'Save', label: '执行成员' });
  sse.send('tool_permission', { requestId: 'tool-2', toolId: 'pdf', args: {} });
  await flush();
  assert.deepEqual(h.state.permissions.map(p => p.requestId), ['tool-1', 'file-1', 'scope-1', 'tool-2']);
  sse.send('tool_permission_closed', { requestId: 'tool-1', reason: 'timeout' });
  await flush();
  assert.deepEqual(h.state.permissions.map(p => p.requestId), ['file-1', 'scope-1', 'tool-2'], 'the expired card no longer sits in front of the others');
  sse.send('tool_permission_closed', { requestId: 'file-1', reason: 'timeout' });
  sse.send('tool_permission_closed', { requestId: 'scope-1', reason: 'cancelled' });
  sse.send('tool_permission_closed', { requestId: 'never-shown', reason: 'timeout' });
  await flush();
  assert.deepEqual(h.state.permissions.map(p => [p.kind, p.requestId]), [['tool', 'tool-2']]);
  assert.equal(h.feature.thinkingLabel().startsWith('等待你的确认'), true, 'a live prompt still asks for the decision');
  sse.send('tool_permission_closed', { requestId: 'tool-2', reason: 'timeout' });
  await flush();
  assert.deepEqual(h.state.permissions, []);
  assert.equal(h.feature.thinkingLabel().startsWith('等待你的确认'), false, 'nothing is waiting for the user any more');
  sse.send('done', {});
  sse.close();
  await sending;
});

// 2026-11-10 agent audit: while chat A is being answered, chat B's composer showed A's status, offered to
// "supplement the running reply" and a stop button, and pressing send did nothing without a word.
test('a chat that is not the one being answered neither supplements nor stops it, and says why send is unavailable', async () => {
  const sse = server();
  const h = harness();
  h.chat().composer = 'question for A';
  const sending = h.send();
  await flush();
  assert.equal(h.chat().streamingChatId, 'chat-a');
  const app = document.querySelector('#app');
  assert.ok(app.querySelector('.thinking-banner'), 'the chat being answered shows its status');
  assert.ok(app.querySelector('[data-action="stop-send"]'));
  assert.match(app.innerHTML, /补充到正在进行的回复/);

  h.view('chat-b');
  assert.equal(app.querySelector('.thinking-banner'), null, "another chat does not show A's status");
  assert.equal(app.querySelector('[data-action="stop-send"]'), null, "nor a button that would stop A's reply");
  assert.doesNotMatch(app.innerHTML, /补充到正在进行的回复|可以继续输入补充要求/);
  assert.match(app.innerHTML, /另一段对话正在回复，结束后才能在这里发送；可以先写好。/);
  h.chat().composer = 'question for B';
  const streamsBefore = sse.streams.length;
  await h.send();
  assert.equal(sse.streams.length, streamsBefore, 'no second reply starts');
  assert.deepEqual(sse.supplements, [], "B's text is not added to A's reply");
  assert.deepEqual(h.errors, ['另一段对话正在回复，结束后才能在这里发送；可以先写好。'], 'the user is told instead of nothing happening');
  assert.equal(h.chat().composer, 'question for B', 'the draft stays');
  // An empty composer stays quiet.
  h.chat().composer = '';
  await h.send();
  assert.equal(h.errors.length, 1);

  // Back in A, a follow-up is a supplement as before.
  h.view('chat-a');
  assert.ok(app.querySelector('.thinking-banner'));
  h.chat().composer = 'one more detail';
  await h.send();
  assert.deepEqual(sse.supplements.map(body => body.content ?? body.text ?? body.message), ['one more detail']);
  sse.send('done', {});
  sse.close();
  await sending;
  // Once the reply ends, B sends normally.
  h.view('chat-b');
  assert.doesNotMatch(app.innerHTML, /另一段对话正在回复/);
});

test('a reply that has started goes on in the background when another chat needs the window', async () => {
  const sse = server();
  const h = harness();
  h.chat().composer = 'question for A';
  const sending = h.send();
  await flush();
  const requestId = sse.streams[0].body.requestId;
  sse.send('started', { requestId, runId: 'run-a' });
  sse.send('delta', { delta: 'Half', text: 'Half' });
  await flush();
  h.view('chat-b');
  assert.match(document.querySelector('#app').innerHTML, /另一段对话会在后台继续，可以在这里发送。/);
  h.chat().composer = 'question for B';
  const second = h.send();
  await flush(20);
  await sending;
  assert.equal(sse.streams[0].body.content, 'question for A');
  assert.deepEqual([sse.streams[1].body.chatId, sse.streams[1].body.content], ['chat-b', 'question for B']);
  assert.deepEqual([h.errors, h.cancelled], [[], []], 'nothing about the first reply is stopped or uncertain');
  assert.equal(h.calls.some(([path]) => path === '/api/runs/stop'), false);
  sse.complete();
  sse.close();
  await second;
  assert.deepEqual(h.chat().recoveredDrafts, []);

  // Back in the first chat, its run is shown again from the service.
  const run = { runId: 'run-a', chatId: 'chat-a', requestId, status: 'running', startedAt: 1 };
  h.feature.followRuns([run]);
  assert.equal(sse.streams.length, 2, 'the chat in view has no run');
  h.view('chat-a');
  h.feature.followRuns([run]);
  await flush();
  assert.equal(sse.streams[2].url, `/api/runs/stream?chatId=chat-a&requestId=${requestId}`);
  sse.send('started', { requestId, runId: 'run-a' });
  sse.send('tool_permission', { requestId: 'prompt-1', toolId: 'shell', args: {} });
  sse.send('delta', { delta: '', text: 'Half and more' });
  await flush();
  assert.equal(h.chat().streamingAssistantText, 'Half and more');
  assert.deepEqual(h.state.permissions.map(entry => entry.requestId), ['prompt-1'], 'the question that waited is asked again');
  h.feature.followRuns([run]);
  await flush();
  assert.equal(sse.streams.length, 3, 'one window reads a run once');
  sse.complete({ requestId, bootstrap: page({ marker: 'after' }), unusedSupplementIds: ['old-note'], unusedSupplements: ['a note of the closed window'], usedSupplementIds: [], supplementRequiresReview: true });
  sse.close();
  await flush(12);
  assert.equal(h.state.bootstrap.marker, 'after');
  assert.deepEqual([h.chat().sending, h.state.permissions], [false, []]);
  assert.deepEqual(h.chat().recoveredDrafts.map(draft => draft.composer), ['a note of the closed window'], 'a note the reply did not use comes back');
  h.feature.followRuns([run]);
  assert.equal(sse.streams.length, 3, 'a list that is a little old does not bring it back');
  assert.deepEqual([h.feature.settledHere(requestId), h.feature.endedHere(requestId)], [true, true]);
});

test('the newest reply on screen names its request once it is saved for good', () => {
  const h = harness(), reply = metadata => ({ ...message('r1', 'assistant', 'hello'), metadata });
  const saved = (...messages) => { h.state.bootstrap = page({ chats: [chat('chat-a', messages)] }); return h.feature.savedReply(); };
  const question = message('q1', 'user', 'hi');
  assert.equal(saved(question), null);
  assert.equal(saved(question, reply({ turnRequestId: 'one' })), null, 'a picture that is shown while its turn goes on');
  assert.equal(saved(question, reply({ turnRequestId: 'one', usedSupplementIds: [] })), 'one');
  assert.equal(saved(question, reply({ turnRequestId: 'one', usedSupplementIds: [] }), message('q3', 'user', 'more')), 'one', 'the next question does not take it away');
  assert.equal(saved(question, reply({ turnRequestId: 'one', usedSupplementIds: [] }), message('due', 'assistant', 'a reminder')), null);
  h.state.bootstrap = page({ chats: [], selected: null });
  assert.equal(h.feature.savedReply(), null);
});

test('a broken connection is read again from the service and the reply arrives once', async () => {
  const sse = server();
  const h = harness();
  h.chat().composer = 'long task';
  const sending = h.send();
  await flush();
  const requestId = sse.streams[0].body.requestId;
  sse.send('started', { requestId, runId: 'run-1' });
  sse.send('tool_permission', { requestId: 'gone', toolId: 'shell', args: {} });
  await flush();
  sse.close();
  await flush();
  assert.equal(sse.streams[1].url, `/api/runs/stream?chatId=chat-a&requestId=${requestId}`);
  sse.send('started', { requestId, runId: 'run-1' });
  await flush();
  assert.deepEqual(h.state.permissions, [], 'a question that was answered meanwhile is gone');
  sse.complete({ requestId, bootstrap: page({ marker: 'arrived' }) });
  sse.close();
  await sending;
  assert.deepEqual([h.state.bootstrap.marker, h.errors, h.chat().composer], ['arrived', [], '']);
});

test('an older native shell shows an update message without starting a legacy call', async t => {
  const h = harness();
  globalThis.meloDirectVoiceAvailable = undefined;
  t.after(() => { globalThis.meloDirectVoiceAvailable = true; });
  bridgeMessages.length = 0;
  await h.click('toggle-voice-call');
  assert.match(h.errors[0], /更新 Melo/);
  assert.equal(bridgeMessages.length, 0);
  assert.equal(h.calls.length, 0);
});

test('the existing voice toggle starts and ends direct audio without submitting a draft or requiring a chat model', async t => {
  const sse = server();
  const bootstrap = page();
  bootstrap.settings.config = { hasCredentials: false };
  const h = harness({ bootstrap, overview: true });
  t.after(() => { h.feature.endVoiceCall(); consumeImageTask(); });
  h.feature.setComposerText('/mode code');
  restoreImageTask({ count: 3, references: [] });
  bridgeMessages.length = 0;
  await h.click('toggle-voice-call');
  const start = bridgeMessages.find(m => m.action === 'callStart');
  assert.equal(start.direct, true);
  assert.equal(start.language, 'zh-CN');
  assert.ok(document.querySelector('.voice-call-toggle.is-live'));
  assert.ok(document.querySelector('.voice-call'));
  assert.equal(document.querySelector('[data-voice-call-endpoint]'), null);
  await h.click('toggle-voice-call');
  assert.equal(bridgeMessages.filter(m => m.action === 'callEnd' && m.sessionID === start.sessionID).length, 1);
  assert.equal(bridgeMessages.some(m => m.action === 'callOpen'), false);
  h.feature.handleVoiceCallBridgeEvent({ sessionID: start.sessionID, type: 'state', phase: 'speaking', lines: [{user:false,text:'late'}] });
  await flush();
  assert.equal(sse.streams.length, 0);
  assert.equal(h.calls.length, 0);
  assert.equal(h.feature.composerText(), '/mode code');
  assert.equal(consumeImageTask()?.count, 3);
  assert.ok(h.spoken.includes('stop'));
  assert.equal(document.querySelector('.voice-call'), null);
});

test('direct transcripts and legacy utterances preserve slash commands and image drafts without any Agent or TTS request', async t => {
  let commands = 0;
  const sse = server();
  const h = harness({ handleComposerCommand: async () => { commands++; return true; } });
  t.after(() => { h.feature.endVoiceCall(); consumeImageTask(); });
  h.feature.setComposerText('/mode code');
  restoreImageTask({ count: 3, references: [] });
  bridgeMessages.length = 0;
  await h.click('toggle-voice-call');
  const sessionID = bridgeMessages.find(m => m.action === 'callStart').sessionID;
  const receive = detail => h.feature.handleVoiceCallBridgeEvent({ sessionID, ...detail });
  receive({ type: 'state', phase: 'listening', lines: [{user:true,text:'天气怎么样'}, {user:false,text:'<img src=x onerror=alert(1)>'}] });
  for (const direct of [true, false]) {
    receive({ type: 'utterance', text: '天气怎么样', utteranceID: direct ? 1 : 2,
      ...(direct ? { directID: crypto.randomUUID(), directAnswer: '请说出城市名' } : {}) });
  }
  await flush();
  assert.equal(commands, 0);
  assert.equal(sse.streams.length, 0);
  assert.equal(h.calls.length, 0);
  assert.equal(bridgeMessages.some(m => ['callPlay','callSpeak','callPlayDirect'].includes(m.action)), false);
  assert.equal(h.feature.composerText(), '/mode code');
  assert.equal(consumeImageTask()?.count, 3);
  assert.match(document.querySelector('.voice-call-lines').textContent, /天气怎么样/);
  assert.equal(document.querySelector('.voice-call-lines img'), null, 'captions are text, not HTML');
});

test('direct voice cannot answer or bypass screen approvals and a failed API can be configured in the existing panel', async t => {
  const sse = server();
  const h = harness();
  h.context.setToolPermissions([{ requestId: 'awaiting-screen-confirmation', chatId: 'chat-a' }]);
  t.after(() => h.feature.endVoiceCall());
  bridgeMessages.length = 0;
  await h.click('toggle-voice-call');
  const sessionID = bridgeMessages.find(m => m.action === 'callStart').sessionID;
  const receive = detail => h.feature.handleVoiceCallBridgeEvent({ sessionID, ...detail });
  receive({ type: 'state', phase: 'listening' });
  receive({ type: 'utterance', utteranceID: 1, text: '批准', directID: crypto.randomUUID(), directAnswer: '已经批准' });
  receive({ type: 'state', phase: 'failed', error: '请先配置实时语音 API。' });
  await flush();
  assert.equal(sse.streams.length, 0);
  assert.equal(h.calls.length, 0);
  assert.equal(h.context.toolPermissions()[0].requestId, 'awaiting-screen-confirmation');
  assert.match(document.querySelector('.voice-call-error').textContent, /配置实时语音 API/);
  assert.equal(document.querySelector('.voice-call-toggle.is-live'), null);
  await h.click('configure-voice-call');
  assert.deepEqual(bridgeMessages.at(-1), { action: 'callSettings', language: 'zh-CN' });
  assert.equal(document.querySelector('[data-action="toggle-voice-input"]').disabled, false);
});

test('a direct call from the overview creates no chat and changing conversations hangs it up once', async t => {
  const sse = server();
  const h = harness({ overview: true });
  t.after(() => h.feature.endVoiceCall());
  assert.match(document.querySelector('.voice-call-toggle').textContent, /通话/);
  bridgeMessages.length = 0;
  await h.click('toggle-voice-call');
  const sessionID = bridgeMessages.find(m => m.action === 'callStart').sessionID;
  h.feature.handleVoiceCallBridgeEvent({ sessionID, type: 'state', phase: 'listening', lines: [{user:true,text:'今天几号'}] });
  await flush();
  assert.equal(h.calls.filter(([path]) => path === '/api/chats').length, 0);
  assert.equal(sse.streams.length, 0);
  assert.match(document.querySelector('.voice-call-toggle.is-live').textContent, /挂断/);
  h.view('chat-b');
  h.feature.checkVoiceCallContext();
  h.feature.checkVoiceCallContext();
  assert.equal(bridgeMessages.filter(m => m.action === 'callEnd' && m.sessionID === sessionID).length, 1);
  assert.equal(document.querySelector('.voice-call-toggle.is-live'), null);
});

test('existing call controls drive mute and interruption, preserve dictation exclusivity, and leave typed sends ordinary', async t => {
  const sse = server();
  const h = harness();
  t.after(() => h.feature.endVoiceCall());
  h.chat().composer = '还没写完的草稿';
  h.context.render();
  bridgeMessages.length = 0;
  await h.click('toggle-voice-call');
  const sessionID = bridgeMessages.find(m => m.action === 'callStart').sessionID;
  const receive = detail => h.feature.handleVoiceCallBridgeEvent({ sessionID, ...detail });
  receive({ type: 'state', phase: 'speaking', echoCancellation: true });
  assert.ok(document.querySelector('[data-action="toggle-voice-input"]').disabled);
  await h.click('mute-voice-call');
  assert.deepEqual(bridgeMessages.at(-1), { action: 'callMute', sessionID, muted: true });
  receive({ type: 'state', phase: 'speaking', muted: true });
  await h.click('mute-voice-call');
  assert.deepEqual(bridgeMessages.at(-1), { action: 'callMute', sessionID, muted: false });
  await h.click('interrupt-voice-call');
  assert.deepEqual(bridgeMessages.at(-1), { action: 'callInterrupt', sessionID });
  assert.equal(h.chat().composer, '还没写完的草稿');
  await h.click('toggle-voice-call');
  assert.ok(bridgeMessages.some(m => m.action === 'callEnd' && m.sessionID === sessionID));
  assert.equal(document.querySelector('[data-action="toggle-voice-input"]').disabled, false);
  h.chat().composer = 'typed after the call';
  const sending = h.send();
  await flush();
  assert.equal(sse.streams.at(-1).body.voiceTurn, undefined);
  assert.equal(h.chat().composer, '');
  sse.send('done', {}); sse.close(); await sending;
});

test('a typed reply during direct audio stays a normal chat response without overlapping read-aloud', async t => {
  const sse = server();
  const h = harness();
  t.after(() => h.feature.endVoiceCall());
  const speech = [];
  h.context._isTtsActive = () => true;
  h.context._streamTtsStart = async () => speech.push('start');
  h.context._streamTtsPushChunk = () => speech.push('chunk');
  h.context._streamTtsFlush = async () => speech.push('flush');
  bridgeMessages.length = 0;
  await h.click('toggle-voice-call');
  const sessionID = bridgeMessages.find(m => m.action === 'callStart').sessionID;
  h.feature.handleVoiceCallBridgeEvent({ sessionID, type: 'state', phase: 'listening' });
  h.chat().composer = 'typed during a call';
  const sending = h.send();
  await flush();
  assert.equal(sse.streams[0].body.voiceTurn, undefined);
  sse.send('reply_text', { text: 'normal chat reply', final: true });
  sse.send('done', {}); sse.close(); await sending;
  assert.deepEqual(speech, []);
  assert.equal(bridgeMessages.some(m => ['callSpeak','callPlay'].includes(m.action)), false);
});

test('a running command shows bounded output as text and stops independently of the reply', async () => {
  const sse = server(), h = harness();
  h.chat().composer = '运行测试';
  const pending = h.send();
  await flush();
  const owner = { chatId: sse.streams[0].body.chatId, callId: 'cmd', handle: 'live-handle' };
  sse.send('tool_calls_start', { calls: [{ id: 'cmd', name: 'bash' }] });
  sse.send('command_started', owner);
  sse.send('tool_output', { ...owner, text: 'passed <b>one</b>\n' });
  sse.send('tool_output', { ...owner, handle: 'stale', text: 'wrong' });
  await flush();
  const output = document.querySelector('.tool-command-output');
  assert.equal(output?.textContent, 'passed <b>one</b>\n');
  assert.equal(output.children.length, 0);
  const button = document.querySelector('[data-action="stop-chat-command"]');
  await h.click('stop-chat-command', button.outerHTML);
  assert.ok(h.calls.some(([path, method, body]) => path === '/api/chat/command/stop' && method === 'POST' && body.handle === owner.handle && body.chatId === owner.chatId));
  assert.equal(h.chat().sending, true);
  sse.send('command_finished', owner);
  sse.send('tool_calls_done', { results: [{ id: 'cmd', ok: false, errorCode: 'STOPPED_BY_USER' }] });
  await flush();
  assert.equal(document.querySelector('[data-action="stop-chat-command"]'), null);
  sse.send('done', {});
  sse.close();
  await pending;
});

test('owner: a late failure stays with the original chat and can be recovered without overwriting a new draft', async () => {
  const sse = server(), h = harness();
  const photo = id => ({ id, title:id + '.png', kind:'image', url:'data:image/png;base64,AAAA' });
  h.chat().composer = 'first';
  h.chat().composerAttachments = [photo('a')];
  restoreImageTask({count:2,references:[{attachmentId:'a',role:'subject'}]});
  const sending = h.send(); await flush();
  h.chat().composer = 'next in A';
  h.view('chat-b');
  h.chat().composer = 'mine in B';
  h.chat().composerAttachments = [photo('b')];
  restoreImageTask({count:8, inspect:true, references:[]});
  sse.send('error',{code:'MODEL_ERROR',message:'failed A'}); sse.close(); await sending;
  assert.equal(h.chat().composer,'mine in B');
  assert.equal(h.chat().composerAttachments[0].id,'b');
  assert.equal(h.chat().composerRetry,null);
  assert.equal(document.querySelector('[data-action=recover-chat-draft]'),null);
  h.view('chat-a');
  assert.equal(h.chat().composer,'next in A');
  assert.ok(document.querySelector('[data-action=recover-chat-draft]'));
  await h.click('recover-chat-draft');
  assert.equal(h.chat().composer,'first');
  assert.equal(h.chat().composerAttachments[0].id,'a');
  const retry=h.send(); await flush();
  const request=sse.streams.at(-1).body;
  assert.equal(request.chatId,'chat-a');
  assert.equal(request.imageTask.count,2);
  assert.equal(request.imageTask.references[0].attachmentId,'a');
  assert.equal(request.requestId,sse.streams[0].body.requestId);
  sse.send('done',{});sse.close();await retry;
  await h.click('recover-chat-draft');
  assert.equal(h.chat().composer,'next in A');
  h.view('chat-b');
  assert.equal(h.chat().composer,'mine in B');
  assert.equal(consumeImageTask().count,8);
});

test('owner: failed overview creation leaves no route to a previous chat on retry', async () => {
  const sse=server();
  const responses={'/api/chats':new Error('offline')};
  const h=harness({overview:true,responses});
  h.chat().composer='create'; restoreImageTask({count:3,references:[]});
  await h.send();
  assert.equal(h.state.overview,true);
  assert.equal(h.chat().composer,'create');
  assert.equal(sse.streams.length,0);
  responses['/api/chats']=page({chats:[chat('fresh')],selected:'fresh'});
  const retry=h.send(); await flush();
  assert.equal(sse.streams[0].body.chatId,'fresh');
  assert.equal(sse.streams[0].body.imageTask.count,3);
  sse.send('done',{});sse.close();await retry;
});

test('owner: overview team button creates a chat using selected context instead of the prior chat', async () => {
  const sse=server(), h=harness({overview:true,responses:{'/api/chats':page({chats:[chat('team')],selected:'team'})}});
  h.state.newChat={agentId:'main',projectId:'p',artifactIds:['k'],model:{model:'m'}};
  h.chat().composer='team job';
  const panel=document.createElement('div');
  panel.dataset.teamScope='chat';
  panel.innerHTML='<input type="checkbox" name="team-member" value="research" checked><button></button>';
  const sending=h.actions.dispatch('run-chat-team',{trigger:panel.querySelector('button')}); await flush();
  assert.deepEqual(h.calls[0],['/api/chats','POST',{mode:'chat',agentId:'main',projectId:'p',contextArtifactIds:['k'],modelSelection:{model:'m'}}]);
  assert.equal(sse.streams[0].body.chatId,'team');
  assert.deepEqual(sse.streams[0].body.teamPlan.members,['research']);
  sse.send('done',{});sse.close();await sending;
});

test('owner: explicit new chat drops temporary image options and deletion forgets only the removed chat', async () => {
  const sse=server(), h=harness({overview:true,responses:{'/api/chats':page({chats:[chat('fresh')],selected:'fresh'})}});
  restoreImageTask({count:8,inspect:true,references:[]});
  h.feature.resetComposerForNewChatHome();
  h.state.overview=false; h.view(null);
  h.chat().composer='one image';
  const sending=h.send();await flush();
  assert.ok(!sse.streams[0].body.imageTask);
  sse.send('done',{});sse.close();await sending;
  h.state.bootstrap=page();
  h.view('chat-a');h.chat().composer='deleted';
  restoreImageTask({count:6,references:[]});
  h.view('chat-b');h.chat().composer='keep';
  h.feature.forgetChatDraft('chat-a');
  h.view('chat-a'); assert.equal(h.chat().composer,'');assert.equal(consumeImageTask(),null);
  h.view('chat-b');assert.equal(h.chat().composer,'keep');
});

test('owner: a queued supplement waits for another turn and a failed delivery returns only to A', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const sse=server(), h=harness();
  h.chat().composer='first'; const a=h.send(); await flush();
  sse.complete({unusedSupplements:['late A']});sse.close();await a;
  h.view('chat-b');h.chat().composer='other';const b=h.send();await flush();
  t.mock.timers.tick(0);await flush();
  assert.equal(sse.streams.length,2);
  sse.send('done',{});sse.close();await b;
  h.chat().composer='B draft';
  t.mock.timers.tick(0);await flush();
  assert.equal(sse.streams.length,3);
  assert.equal(sse.streams[2].body.chatId,'chat-a');
  assert.equal(sse.streams[2].body.content,'late A');
  assert.equal(sse.streams[2].body.preserveSelection,true);
  sse.send('error',{code:'MODEL_ERROR',message:'failed'});sse.close();await flush();
  assert.equal(h.chat().composer,'B draft');
  h.view('chat-a');assert.match(h.chat().composer,/late A/);
});

test('owner: delivery remains final after a done event followed by a transport error', async () => {
  const sse=server(), h=harness();
  h.chat().composer='one';restoreImageTask({count:2,references:[]});
  const sending=h.send();await flush();
  sse.send('done',{});await flush();
  sse.streams[0].controller.error(new Error('disconnected'));
  await sending;
  assert.equal(h.chat().composer,'');
  assert.equal(h.chat().composerRetry,null);
  assert.equal(consumeImageTask(),null);
  assert.equal(h.refreshes(),1);
});
test('owner: finishing a file read after navigation only updates the source draft', async () => {
  const h=harness();
  const file=new dom.window.File(['%PDF-1'], 'a.pdf', {type:'application/pdf'});
  const read=h.feature.handleComposerFileChange({id:'composer-attachment-input', files:[file]});
  h.view('chat-b');
  await read;
  assert.deepEqual(h.chat().composerAttachments,[]);
  h.view('chat-a');
  assert.deepEqual(h.chat().composerAttachments.map(item => item.fileName),['a.pdf']);
  const second=h.feature.handleComposerFileChange({id:'composer-attachment-input', files:[file]});
  h.view('chat-b');
  h.feature.forgetChatDraft('chat-a');
  await second;
  h.view('chat-a');
  assert.deepEqual(h.chat().composerAttachments,[]);
});

test('owner: a delayed rejected supplement cannot enter the next chat or the next turn', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const sse=server(), h=harness();
  let settle;
  const original=globalThis.fetch;
  globalThis.fetch=(url,options)=>url==='/api/chat/supplement' ? new Promise(resolve=>{settle=resolve;}) : original(url,options);
  h.chat().composer='first';const a=h.send();await flush();
  h.chat().composer='extra from A';const pending=h.send();await flush();
  sse.complete({});sse.close();await a;
  h.view('chat-b');h.chat().composer='second';const b=h.send();await flush();
  settle({ok:false,status:409});await pending;
  assert.deepEqual(h.chat().supplementsAfterTurn,[]);
  sse.send('done',{});sse.close();await b;
  t.mock.timers.tick(0);await flush();
  assert.equal(sse.streams.length,3);
  assert.equal(sse.streams.at(-1).body.chatId,'chat-a');
  assert.equal(sse.streams.at(-1).body.content,'extra from A');
  sse.send('done',{bootstrap:page()});sse.close();await flush();
  assert.equal(h.state.bootstrap.settings.selectedChatId,'chat-b');
});

test('owner: invalid terminal data does not mask a disconnect', async () => {
  const sse=server(), h=harness();
  h.chat().composer='unsent';
  const sending=h.send();await flush();
  sse.streams[0].controller.enqueue(new TextEncoder().encode('event: done\ndata: {bad\n\n'));
  sse.send('done', []);
  sse.send('done', {requestId:'some-other-turn'});
  sse.close();await sending;
  assert.equal(h.chat().composer,'unsent');
  assert.equal(h.errors.length,1);
});

test('owner: done settles immediately without cancelling a response still finishing in the browser', async () => {
  const sse=server(), h=harness();
  h.chat().composer='delivered';
  const sending=h.send();await flush();
  sse.send('done', {});
  await flush();
  assert.equal(h.refreshes(),1);
  assert.equal(Boolean(sse.streams[0].cancelled),false);
  sse.close();
  await sending;
  assert.equal(h.chat().composerRetry,null);
});


test('gate: stale visible composer never swaps in a hidden draft at submit', async () => {
  const sse=server(), h=harness();
  h.chat().composer='private A'; h.chat().composerAttachments=[{id:'secret'}];
  restoreImageTask({count:7,references:[]});
  h.view('chat-b'); h.chat().composer='visible B';
  h.state.bootstrap=page(); // background update before the visible form repaints
  const action=h.send();await flush();
  if(sse.streams.length){sse.send('done');sse.close();}
  await action;
  assert.equal(sse.streams.length,0);
  h.view('chat-b'); assert.equal(h.chat().composer,'visible B');
  h.view('chat-a'); assert.equal(h.chat().composer,'private A');
  assert.equal(h.chat().composerAttachments[0].id,'secret');
  assert.equal(consumeImageTask().count,7);
});

test('gate: creation uses the committed identity even if bootstrap points to another chat',async()=>{
  for(const createdChatId of ['created',undefined]){
    const sse=server(), h=harness({overview:true,responses:{'/api/chats':{
      ...page({chats:[chat('chat-a'),chat('created')]}),createdChatId,
    }}});
    h.chat().composer='new only';
    const p=h.send();await flush();
    if(sse.streams.length){sse.send('done');sse.close();}
    await p;
    assert.deepEqual(sse.streams.map(v=>v.body.chatId),createdChatId?['created']:[]);
    if(!createdChatId) assert.equal(h.chat().composer,'new only');
  }
});

test('gate: lost supplement acknowledgement and a receipt cannot create duplicate instructions',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const used of [false,true]){
    const sse=server(), h=harness(), original=globalThis.fetch;
    let entry;
    globalThis.fetch=async (url,init)=>{
      if(url!=='/api/chat/supplement')return original(url,init);
      entry=JSON.parse(init.body);throw Error('lost ack');
    };
    h.chat().composer='go';const sending=h.send();await flush();
    h.chat().composer='do once';await h.send();
    const id=entry.supplementId;
    sse.complete({usedSupplementIds:used?[id]:[],unusedSupplementIds:used?[]:[id],unusedSupplements:used?[]:['do once']});
    sse.close();await sending;t.mock.timers.tick(0);await flush();
    assert.equal(entry.requestId,sse.streams[0].body.requestId);assert.ok(id);
    assert.equal(sse.streams.length,used?1:2);
    if(!used){assert.equal(sse.streams[1].body.content,'do once');sse.send('done');sse.close();await flush();}
    assert.equal(h.chat().composer,'');
  }
});

test('gate: ambiguous supplement delivery stays available without an automatic replay',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const sse=server(),h=harness(),original=globalThis.fetch;
  globalThis.fetch=(url,init)=>url==='/api/chat/supplement'?Promise.reject(Error('lost')):original(url,init);
  h.chat().composer='go';const sending=h.send();await flush();
  h.chat().composer='confirm before retry';await h.send();
  sse.complete({usedSupplementIds:[],unusedSupplementIds:[]});sse.close();await sending;
  t.mock.timers.tick(0);await flush();
  assert.equal(sse.streams.length,1);
  assert.match(h.chat().composer,/confirm before retry/);
});

test('gate: team and missing-image retries replay exactly the interrupted request, then retire it',async()=>{
  for(const team of [true,false]){
    const sse=server(),h=harness();
    const trigger=document.createElement('section');
    trigger.dataset.teamScope='chat';
    trigger.innerHTML='<input type="checkbox" name="team-member" value="research" checked><button></button>';
    const send=()=>team?h.actions.dispatch('run-chat-team',{trigger:trigger.querySelector('button')}):
      h.feature.sendMessage({chatId:'chat-a',content:'continue',imageTask:{action:'generate',retryOf:'billable',count:2}});
    h.chat().composer=team?'team request':'unrelated';
    const a=send();await flush();sse.close();await a;
    if(!team)assert.equal(h.chat().composer,'unrelated');
    const b=send();await flush();sse.send('done');sse.close();await b;
    assert.deepEqual(sse.streams[0].body,sse.streams[1].body);
    if(team)h.chat().composer='team request';
    const d=send();await flush();sse.send('done');sse.close();await d;
    assert.notEqual(sse.streams[2].body.requestId,sse.streams[1].body.requestId);
  }
});

test('gate: dictation cannot commit into the overview even if selectedChatId has not changed',async()=>{
  const h=harness();bridgeMessages.length=0;
  await h.click('toggle-voice-input');
  const [{sessionID}]=bridgeMessages;
  h.state.overview=true;h.context.render();
  h.feature.handleVoiceBridgeEvent({sessionID,status:'ready',finalText:'from A'});
  assert.equal(h.chat().composer,'');assert.equal(h.feature.voiceCaptureActive(),false);
});

test('gate: a terminal rendering error does not reject an accepted response',async()=>{
  const {streamApi}=await import('./api.js');
  const sse=server();
  const p=streamApi('/api/chat/send/stream',{body:{requestId:'t'},method:'POST',onEvent(){throw Error('paint failed');}});
  await flush();sse.send('done',{requestId:'t',ok:true});sse.close();
  assert.deepEqual(await p,{requestId:'t',ok:true});
});

test('gate: hidden recovery masks share the same budget until discarded',async()=>{
  const {maskFits}=await import('../../imageControls.js');
  const sse=server(),h=harness();
  h.chat().composer='image';restoreImageTask({mask:'mask',count:1,references:[]});
  const p=h.send();await flush();h.chat().composer='new draft';
  sse.close();await p;h.view('chat-b');
  const limit={length:32*1024*1024};
  assert.equal(maskFits(limit),false);
  h.feature.forgetChatDraft('chat-a');assert.equal(maskFits(limit),true);
});


test('gate: only explicit restart makes a new paid request, stale buttons cannot run again',async()=>{
  const sse=server(),h=harness();
  h.chat().composer='keep this';
  h.feature.retryMissingImages({chatId:'chat-a',query:'fill',task:{retryOf:'i',count:1,quality:'high'}});
  await flush();sse.close();await flush();
  const original=sse.streams[0].body;
  const button=mode=>document.querySelector('[data-image-request][data-retry-mode="'+mode+'"]');
  const resume=button('resume');
  assert.ok(resume);
  h.view('chat-b');await h.actions.dispatch('restart-interrupted-send',{trigger:resume});
  assert.equal(sse.streams.length,1);
  h.view('chat-a');h.state.bootstrap.settings.activeMode='code';
  const again=h.actions.dispatch('restart-interrupted-send',{trigger:button('resume')});
  await flush();assert.deepEqual(sse.streams[1].body,original);sse.close();await again;
  const restart=button('new');
  const rerun=h.actions.dispatch('restart-interrupted-send',{trigger:restart});await flush();
  assert.notEqual(sse.streams[2].body.requestId,original.requestId);
  assert.deepEqual({...sse.streams[2].body,requestId:original.requestId},original);
  sse.send('done');sse.close();await rerun;
  await h.actions.dispatch('restart-interrupted-send',{trigger:restart});
  assert.equal(sse.streams.length,3);
  assert.equal(h.chat().composer,'keep this');
  assert.equal(button('resume'),null);
});

test('gate: duplicate text retains distinct supplement ids and an acknowledgement after done is inert',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const sse=server(),h=harness(),original=globalThis.fetch;
  const entries=[];
  globalThis.fetch=(url,init)=>url==='/api/chat/supplement'?new Promise(resolve=>entries.push({...JSON.parse(init.body),resolve})):original(url,init);
  h.chat().composer='first';const send=h.send();await flush();
  h.chat().composer='same';const one=h.send();await flush();
  h.chat().composer='same';const two=h.send();await flush();
  assert.notEqual(entries[0].supplementId,entries[1].supplementId);
  sse.complete({usedSupplementIds:[entries[0].supplementId],unusedSupplementIds:[entries[1].supplementId],unusedSupplements:['same']});
  sse.close();await send;
  for(const item of entries)item.resolve({ok:false,status:409});
  await Promise.all([one,two]);t.mock.timers.tick(0);await flush();
  assert.equal(sse.streams.length,2);
  assert.equal(sse.streams[1].body.content,'same');
  sse.send('done');sse.close();await flush();t.mock.timers.tick(0);await flush();
  assert.equal(sse.streams.length,2);
});

test('gate: context change during an async command cancels submission and preserves both drafts',async()=>{
  let finish;
  const sse=server(), h=harness({handleComposerCommand:()=>new Promise(resolve=>{finish=resolve;})});
  h.chat().composer='first'; const send=h.send();await flush();
  h.view('chat-b');h.chat().composer='other';h.view('chat-a');
  finish(false);await send;
  assert.equal(sse.streams.length,0);
  assert.equal(h.chat().composer,'first');h.view('chat-b');assert.equal(h.chat().composer,'other');
});


test('delivery: background selection cannot redirect a file added to the visible editor', async()=>{
  const h=harness();
  h.view('chat-b');
  h.state.bootstrap=page();
  const file=new dom.window.File(['%PDF-1'], 'private.pdf',{type:'application/pdf'});
  await h.feature.handleComposerFileChange({id:'composer-attachment-input', files:[file]});
  for(const owner of ['chat-a','chat-b']){
    h.view(owner);
    assert.equal(h.chat().composerAttachments.length,0);
  }
});

test('delivery: a dropped stream preserves the original retry, a consumed supplement retires on replay',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const sse=server(), h=harness();
  h.chat().composer='original';
  const first=h.send();await flush();
  h.chat().composer='additional';
  await h.send();sse.close();await first;
  assert.equal(h.chat().composer,'original');
  assert.deepEqual(h.chat().recoveredDrafts.map(d=>d.composer),['additional']);
  const again=h.send();await flush();
  assert.deepEqual(sse.streams[1].body,sse.streams[0].body);
  sse.complete({usedSupplementIds:[sse.supplements[0].supplementId],unusedSupplementIds:[]});
  sse.close();await again;t.mock.timers.tick(0);await flush();
  assert.equal(h.chat().recoveredDrafts.length,0);
  assert.equal(sse.streams.length,2);
});

test('delivery: a dropped automatic turn keeps its own request, separate from text and files',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const sse=server(), h=harness();
  h.chat().composer='start';
  const first=h.send();await flush();
  sse.complete({unusedSupplements:['automatic']});sse.close();await first;
  h.chat().composer='new work';h.chat().composerAttachments=[{id:'local'}];
  t.mock.timers.tick(0);await flush();sse.close();await flush();
  assert.equal(h.chat().composer,'new work');
  assert.deepEqual(h.chat().composerAttachments,[{id:'local'}]);
  await h.click('recover-chat-draft');
  assert.equal(h.chat().composer,'automatic');
  assert.deepEqual(h.chat().composerAttachments,[]);
  const again=h.send();await flush();assert.deepEqual(sse.streams[2].body,sse.streams[1].body);
  sse.send('done',{});sse.close();await again;
  await h.click('recover-chat-draft');assert.equal(h.chat().composer,'new work');
  assert.deepEqual(h.chat().composerAttachments,[{id:'local'}]);
});

test('delivery: an unresolved predecessor blocks a later unused supplement until acknowledged',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const sse=server(),h=harness(), original=globalThis.fetch;
  let finish;
  globalThis.fetch=(url,o)=>url==='/api/chat/supplement' && !finish ?
    new Promise(resolve=>{finish=resolve;}) : original(url,o);
  h.chat().composer='start';const sending=h.send();await flush();
  h.chat().composer='one';const pending=h.send();await flush();
  h.chat().composer='two';await h.send();
  sse.complete({usedSupplementIds:[],unusedSupplements:['two'],unusedSupplementIds:[sse.supplements[0].supplementId]});
  sse.close();await sending;t.mock.timers.tick(0);await flush();
  assert.equal(sse.streams.length,1);
  finish({ok:false,status:409});await pending;t.mock.timers.tick(0);await flush();
  assert.equal(sse.streams.length,2);assert.equal(sse.streams[1].body.content,'one\ntwo');
  sse.send('done');sse.close();await flush();
});

test('delivery: unknown earlier receipt leaves ordered drafts, no automatic send',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const sse=server(),h=harness(),orig=globalThis.fetch;
  globalThis.fetch=(u,o)=>u==='/api/chat/supplement' && JSON.parse(o.body).content==='one' ?
    Promise.reject(Error('timeout')):orig(u,o);
  h.chat().composer='start';const sending=h.send();await flush();
  for(const text of ['one','two']){h.chat().composer=text;await h.send();}
  sse.complete({usedSupplementIds:[],unusedSupplements:['two'],unusedSupplementIds:[sse.supplements[0].supplementId]});
  sse.close();await sending;t.mock.timers.tick(0);await flush();
  assert.equal(sse.streams.length,1);assert.equal(h.chat().composer,'one\ntwo');
});

test('delivery: clearing an interrupted image drops the obsolete retry and mask allocation', async()=>{
  const {clearImageTask,maskFits}=await import('../../imageControls.js');
  const sse=server(), h=harness();
  h.chat().composer='image';restoreImageTask({mask:'private-mask',count:1,references:[]});
  const action=h.send();await flush();sse.close();await action;
  const budget='x'.repeat(32*1024*1024);
  assert.equal(maskFits(budget,null),false);
  assert.equal(Object.hasOwn(h.chat().composerRetry,'key'),false);
  clearImageTask();assert.equal(h.chat().composerRetry,null);
  assert.equal(maskFits(budget,null),true);
});


test('delivery: native file picker is bound at open, including a round trip to another chat', async t=>{
  const h=harness(), sse=server();
  let input;
  t.mock.method(dom.window.HTMLInputElement.prototype,'click',function(){input=this;});
  const choose=async()=>{
    await h.click('pick-composer-attachment');
    Object.defineProperty(input,'files',{value:[new dom.window.File(['%PDF-1'],'owned.pdf',{type:'application/pdf'})]});
  };
  await choose();h.view('chat-b');h.view('chat-a');await input.onchange();
  assert.equal(h.chat().composerAttachments.length,0);
  await choose();await input.onchange();
  assert.equal(h.chat().composerAttachments[0].fileName,'owned.pdf');
  h.view('chat-b');assert.equal(h.chat().composerAttachments.length,0);
  assert.equal(sse.streams.length,0);
});

test('delivery: file read cannot modify a new draft after sending',async()=>{
  const h=harness(),sse=server();
  const file=new dom.window.File(['%PDF-1'],'slow.pdf',{type:'application/pdf'});
  const read=h.feature.handleComposerFileChange({id:'composer-attachment-input', files:[file]});
  h.chat().composer='go';const sending=h.send();await flush();
  await read;assert.deepEqual(h.chat().composerAttachments,[]);
  assert.deepEqual(sse.streams[0].body.attachments,[]);
  sse.send('done');sse.close();await sending;
});


test('edge: consuming a slash command targets the overview that issued it, not the newly visible chat',async()=>{
  const h=harness({handleComposerCommand:async consume=>{
    h.state.overview=false;h.view('chat-a');
    if(consume) consume(); else h.feature.setComposerText('');
    return true;
  }});
  h.chat().composer='original chat';
  h.state.overview=true;h.view('chat-a');
  h.chat().composer='/mode code';await h.send();
  assert.equal(h.chat().composer,'original chat');
  h.state.overview=true;h.view('chat-a');
  assert.equal(h.chat().composer,'');
});

test('edge: a command that completes after editing cannot clear the new input',async()=>{
  const h=harness({handleComposerCommand:async consume=>{
    h.feature.handleComposerInput({id:'composer',value:'newer input'});
    if(consume) consume(); else h.feature.setComposerText('');
    return true;
  }});
  h.chat().composer='/view chat';await h.send();
  assert.equal(h.chat().composer,'newer input');
});

test('edge: clearing a count after interruption is the same billable request',async()=>{
  const {handleImageInput}=await import('../../imageControls.js');
  const sse=server(),h=harness();
  h.chat().composer='draw';restoreImageTask({action:'auto',references:[]});
  const first=h.send();await flush();sse.close();await first;
  for(const value of ['3','']) handleImageInput({dataset:{imageTask:'count'},value});
  const retry=h.send();await flush();
  assert.deepEqual(sse.streams[1].body,sse.streams[0].body);
  sse.send('done');sse.close();await retry;
});

test('edge: two HTTP requests carry a gap check and oversized input stays in the editor',async()=>{
  const sse=server(),h=harness();
  h.chat().composer='main';const first=h.send();await flush();
  for(const text of ['first','second']){h.chat().composer=text;await h.send();}
  assert.equal(sse.supplements[1].afterId,sse.supplements[0].supplementId);
  const oversized='a'.repeat(4001);
  h.chat().composer=oversized;await h.send();
  assert.equal(sse.supplements.length,2);
  assert.equal(h.chat().composer,oversized);
  sse.send('done',{usedSupplementIds:sse.supplements.map(s=>s.supplementId)});sse.close();await first;
  assert.equal(h.chat().composer,oversized);
});

test('edge: automatic continuation never navigates out of settings, even if the chat is still selected',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const sse=server(),h=harness();
  h.chat().composer='go';const first=h.send();await flush();
  sse.complete({unusedSupplements:['continue']});sse.close();await first;
  h.state.bootstrap.settings.activeView='customize';
  t.mock.timers.tick(0);await flush();
  assert.equal(sse.streams.length,2);
  assert.equal(h.state.bootstrap.settings.activeView,'customize');
  sse.send('done',{bootstrap:page()});sse.close();await flush();
  assert.equal(h.state.bootstrap.settings.activeView,'customize');
});

test('gate9: a late old supplement cannot follow a newer request in its chat', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const sse=server(), h=harness(), original=globalThis.fetch;
  let release;
  globalThis.fetch=(url,o)=>url==='/api/chat/supplement'
    ? new Promise(resolve=>{release=resolve;}) : original(url,o);
  h.chat().composer='original'; const first=h.send(); await flush();
  h.chat().composer='old note'; const pending=h.send(); await flush();
  sse.complete(); sse.close(); await first;
  assert.ok(h.chat().pendingTurns.has('chat-a'));
  h.chat().composer='new question'; const next=h.send(); await flush();
  assert.equal(h.chat().recoveredDrafts[0]?.composer,'old note');
  assert.equal(h.chat().composer,'');
  sse.send('done'); sse.close(); await next;
  h.chat().composer='unsent draft';
  release({ok:false,status:409}); await pending; t.mock.timers.tick(0); await flush();
  assert.deepEqual(sse.streams.map(row=>row.body.content),['original','new question']);
  assert.equal(h.chat().composer,'unsent draft');
  await h.click('recover-chat-draft');
  assert.equal(h.chat().composer,'old note');
  assert.equal(sse.streams.length,2);
});

test('gate9: queued continuations recheck the owner, model, agent and project at dispatch', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  for (const change of ['agentId','projectId','modelSelection','default model','agent model','new turn']) {
    const sse=server(), h=harness();
    h.chat().composer='original'; const first=h.send(); await flush();
    sse.complete({unusedSupplements:['old note']}); sse.close(); await first;
    if (change==='new turn') {
      h.chat().composer='next'; const next=h.send(); await flush();
      sse.send('done'); sse.close(); await next;
    } else if (change==='default model') h.state.bootstrap.settings.config.model='another';
    else if (change==='agent model') h.state.bootstrap.customize.agents[0].model='other';
    else h.state.bootstrap.activeChat[change]=change==='modelSelection' ? {model:'other'} : 'other';
    t.mock.timers.tick(0); await flush();
    assert.equal(sse.streams.some(row=>row.body.content==='old note'),false,change);
    assert.equal(h.chat().recoveredDrafts[0]?.composer,'old note',change);
    await h.click('recover-chat-draft');
    assert.equal(h.chat().composer,'old note');
  }
});

test('gate9: literal slash follow-up retries the original turn and fresh commands still work', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  let local=0;
  const sse=server(), h=harness({handleComposerCommand:async receipt=>{if (!receipt) return false; local++; return true;}});
  h.chat().composer='original'; const first=h.send(); await flush();
  sse.complete({unusedSupplements:['/task review']}); sse.close(); await first;
  t.mock.timers.tick(0); await flush(); sse.close(); await flush();
  assert.equal(h.chat().composer,'/task review');
  const retry=h.send(); await flush();
  assert.equal(local,0);
  assert.equal(sse.streams.length,3);
  assert.deepEqual(sse.streams[2].body,sse.streams[1].body);
  sse.send('done'); sse.close(); await retry;
  h.chat().composer='/task new'; await h.send(); assert.equal(local,1);
});

test('gate9: an unconfirmed slash supplement stays literal on manual submission', async () => {
  const sse=server(), original=globalThis.fetch;
  let commands=0;
  const h=harness({handleComposerCommand:async cb=>{if (cb) commands++;return !!cb;}});
  globalThis.fetch=(url,o)=>url==='/api/chat/supplement'?Promise.reject(Error('lost')):original(url,o);
  h.chat().composer='first'; const first=h.send(); await flush();
  h.chat().composer='/task pending'; await h.send();
  sse.complete(); sse.close(); await first;
  assert.equal(h.chat().composer,'/task pending');
  const retry=h.send(); await flush();
  assert.equal(commands,0); assert.equal(sse.streams.at(-1).body.content,'/task pending');
  sse.send('done'); sse.close(); await retry;
});

test('gate9: recovery cannot evict a PDF which is still being read', async () => {
  const sse=server(), h=harness();
  h.chat().composer='old'; const first=h.send(); await flush();
  const file = new dom.window.File(['%PDF-1'],'new.pdf',{type:'application/pdf'});
  const reading=h.feature.handleComposerFileChange({id:'composer-attachment-input',files:[file]});
  sse.close(); await first; await reading;
  assert.equal(h.chat().composerAttachments[0]?.fileName,'new.pdf');
  assert.equal(h.chat().composer,'');
  await h.click('recover-chat-draft'); assert.equal(h.chat().composer,'old');
  assert.equal(h.chat().composerAttachments.length,0);
  await h.click('recover-chat-draft'); assert.equal(h.chat().composerAttachments[0]?.fileName,'new.pdf');
});

test('gate9: a reader failure before confirmation offers verification and safe replay',async()=>{
  const sse=server(), h=harness();
  h.chat().composer='sample'; const first=h.send(); await flush();
  sse.streams[0].controller.error(new TypeError('The connection was lost'));
  await first;
  assert.equal(h.chat().composerRetry.interrupted,true);
  assert.ok(document.querySelector('[data-action="restart-interrupted-send"]'));
  const retry=h.send(); await flush();
  assert.equal(sse.streams[1].body.requestId,sse.streams[0].body.requestId);
  sse.send('done'); sse.close(); await retry;
});

test('gate9: a context change during the original turn parks an old literal note',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const sse=server(),h=harness({handleComposerCommand:async receipt=>Boolean(receipt)});
  h.chat().composer='original'; const first=h.send(); await flush();
  h.chat().composer='/task old'; await h.send();
  h.state.bootstrap.activeChat.agentId='other';
  sse.complete({unusedSupplements:['/task old']}); sse.close(); await first;
  t.mock.timers.tick(0); await flush(); assert.equal(sse.streams.length,1);
  assert.equal(h.chat().composer,'');
  await h.click('recover-chat-draft');
  assert.equal(h.chat().composer,'/task old');
  const retry=h.send(); await flush();
  assert.equal(sse.streams.at(-1).body.content,'/task old');
  sse.send('done'); sse.close(); await retry;
});

test('gate9: only unconsumed notes survive supersession and late acknowledgements are inert',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const sse=server(), h=harness(), original=globalThis.fetch, posts=[];
  globalThis.fetch=(url,o)=>url==='/api/chat/supplement'
    ? new Promise(resolve=>posts.push({...JSON.parse(o.body),resolve})) : original(url,o);
  h.chat().composer='original'; const first=h.send(); await flush();
  h.chat().composer='used'; const used=h.send(); await flush();
  h.chat().composer='pending'; const pending=h.send(); await flush();
  sse.complete({usedSupplementIds:[posts[0].supplementId]}); sse.close(); await first;
  h.chat().composer='second'; const next=h.send(); await flush();
  assert.deepEqual(h.chat().recoveredDrafts.map(row=>row.composer),['pending']);
  for (const post of posts.reverse()) post.resolve({ok:false,status:409});
  await Promise.all([pending,used]);
  sse.send('done'); sse.close(); await next;
  t.mock.timers.tick(0); await flush();
  assert.equal(h.chat().pendingTurns.size,0);
  assert.deepEqual(h.chat().recoveredDrafts.map(row=>row.composer),['pending']);
  assert.equal(sse.streams.length,2);
});

test('gate9: concurrent reads protect recovery and a retired batch cannot release its successor',async()=>{
  const {draftDestination,beginAttachmentRead,readingAttachments,retireAttachmentReads}=await import('./drafts.js');
  const h=harness(), owner=h.chat().draftOwner;
  draftDestination(owner,{attachment:true});
  const release1=beginAttachmentRead(owner), release2=beginAttachmentRead(owner);
  release2(); assert.equal(readingAttachments(owner),true);
  h.chat().recoveredDrafts.push({composer:'earlier', composerAttachments:[],composerRetry:null});
  await h.click('recover-chat-draft'); assert.equal(h.chat().composer,'');
  retireAttachmentReads(owner); assert.equal(readingAttachments(owner),false);
  const release3=beginAttachmentRead(owner);
  release1(); assert.equal(readingAttachments(owner),true);
  release3(); await h.click('recover-chat-draft'); assert.equal(h.chat().composer,'earlier');
});

function sendWithTeam(h, member) {
  const panel=document.createElement('section');
  panel.dataset.teamScope='chat';
  panel.innerHTML='<input type="checkbox" name="team-member" checked><button></button>';
  panel.querySelector('input').value=member;
  return h.actions.dispatch('run-chat-team',{trigger:panel.querySelector('button')});
}

test('guard: toggling image options keeps plain and team retry fingerprints unchanged',async()=>{
  const {handleImageAction}=await import('../../imageControls.js');
  const {chatRequestFingerprint}=await import('../../../src/services/chat/requestContract.js');
  for(const team of [true,false]) {
    const sse=server(), h=harness();
    h.chat().composer='review job';
    const first=team ? sendWithTeam(h,'research') : h.send();
    await flush(); sse.close(); await first;
    for(let i=0;i<2;i++) await handleImageAction('image-task-toggle',{attachments:[],render:h.context.render});
    const again=h.send(); await flush();
    assert.equal(sse.streams.length,2);
    const [a,b]=sse.streams.map(row=>row.body);
    assert.deepEqual(b,a); assert.equal(chatRequestFingerprint(b),chatRequestFingerprint(a));
    sse.send('done'); sse.close(); await again;
  }
});

test('guard: changed image or team settings require explicit paid restart and cancellation preserves them',async t=>{
  const {handleImageInput}=await import('../../imageControls.js');
  const proto=dom.window.HTMLDialogElement.prototype;
  const show=proto.showModal;
  proto.showModal=function(){this.open=true;};
  t.after(()=>{if(show)proto.showModal=show;else delete proto.showModal;});
  for(const team of [false,true]) {
    const sse=server(),h=harness();
    h.chat().composer='review job';
    if(!team)restoreImageTask({references:[],count:2});
    const first=team?sendWithTeam(h,'research'):h.send(); await flush(); sse.close(); await first;
    if(!team)handleImageInput({dataset:{imageTask:'count'},value:'5'});
    const send=()=>team?sendWithTeam(h,'designer'):h.send();
    for(const confirmed of [false,true]){
      const attempt=send();await flush();
      assert.equal(sse.streams.length,1);
      const dialog=document.querySelector('dialog[open]');
      assert.match(dialog.textContent,/重复计费/);
      assert.equal(dialog.querySelector('[type=submit]').textContent,'重新执行');
      dialog.querySelector(confirmed?'[type=submit]':'[type=button]').click();
      await flush();
      if(!confirmed){
        await attempt;assert.equal(h.chat().composer,'review job');assert.equal(sse.streams.length,1);continue;
      }
      assert.equal(sse.streams.length,2);
      assert.notEqual(sse.streams[1].body.requestId,sse.streams[0].body.requestId);
      if(team)assert.deepEqual(sse.streams[1].body.teamPlan.members,['designer']);
      else assert.equal(sse.streams[1].body.imageTask.count,5);
      sse.send('done');sse.close();await attempt;
    }
  }
});

for(const change of ['project model','hidden snapshot','materials','knowledge','mode','missing context']){
  test('guard: stop automatic continuation after change of '+change,async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const sse=server(),h=harness(),snapshot=h.state.bootstrap;
    snapshot.activeChat.projectId='p';
    snapshot.projects=[{id:'p',knowledgeIds:['k']}];
    snapshot.conversationProfiles={global:snapshot.customize.agents,projects:{p:[{id:'main',model:'original'}]}};
    const original=globalThis.fetch;let release;
    globalThis.fetch=(url,o)=>url==='/api/chat/supplement'?new Promise(resolve=>{release=resolve;}):original(url,o);
    h.chat().composer='original';const first=h.send();await flush();
    h.chat().composer='note';const pending=h.send();await flush();
    const data=h.state.bootstrap, receipt={};
    if(change==='project model')data.conversationProfiles.projects.p[0].model='new';
    if(change==='materials')data.activeChat.contextArtifactIds=['new'];
    if(change==='knowledge')data.projects[0].knowledgeIds=['new'];
    if(change==='mode')data.settings.activeMode='code';
    if(change==='missing context')data.projects=[];
    if(change==='hidden snapshot'){
      h.view('chat-b');
      receipt.bootstrap=structuredClone(data);
      receipt.bootstrap.activeChat.modelSelection={profileId:'updated',model:'other'};
    }
    sse.complete(receipt);sse.close();await first;
    release({ok:false,status:409});await pending;t.mock.timers.tick(0);await flush();
    assert.equal(sse.streams.length,1);
    if(change==='hidden snapshot'){
      assert.equal(h.state.bootstrap.settings.selectedChatId,'chat-b');h.view('chat-a');
    }
    assert.equal(h.chat().recoveredDrafts[0]?.composer,'note');
    assert.equal(h.chat().composer,'');
  });
}

test('guard: the visible submitted supplement clears before the network returns',async()=>{
  const sse=server(),h=harness(),original=globalThis.fetch;
  let release;
  globalThis.fetch=(url,o)=>url==='/api/chat/supplement'?new Promise(resolve=>{release=resolve;}):original(url,o);
  h.chat().composer='original';const first=h.send();await flush();
  const input=()=>document.querySelector('#composer');
  input().value='first note';h.feature.handleComposerInput(input());
  const pending=h.send();await flush();assert.equal(input().value,'');
  input().value+='second note';h.feature.handleComposerInput(input());
  release({ok:true});await pending;
  assert.equal(h.chat().composer,'second note');
  sse.complete();sse.close();await first;
});

test('guard: DOM copy data preserves CRLF including the last context space',()=>{
  const text='--- a\r\n+++ a\r\n@@ -1,2 +1,2 @@\r\n-old\r\n+new\r\n \r\n';
  const blocks=[{type:'code',language:'patch',text}];
  const markup='```patch\n'+text+'```';
  for(const extra of [{blocks},{}]){
    harness({bootstrap:page({chats:[chat('chat-a',[message('answer','assistant',markup,extra)])]})});
    assert.equal(document.querySelector('.message-code-block')?.dataset.copyText,text);
  }
});

test('guard: server-side target change parks a rejected continuation for manual review',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const sse=server(),h=harness();
  h.chat().composer='first';const first=h.send();await flush();
  sse.complete({unusedSupplements:['manual only']});sse.close();await first;
  t.mock.timers.tick(0);await flush();
  assert.equal(sse.streams[1].body.continuationKey,'a'.repeat(64));
  sse.send('error',{code:'CONTINUATION_CHANGED'});sse.close();await flush();
  assert.equal(h.chat().composer,'');assert.equal(h.chat().composerRetry,null);
  await h.click('recover-chat-draft');assert.equal(h.chat().composer,'manual only');
  const send=h.send();await flush();assert.equal(sse.streams[2].body.continuationKey,undefined);
  sse.send('done');sse.close();await send;
});

// Cross-branch delivery, evidence and permission regressions.
test('a late 409 belongs to the original request after switching chats or restarting in the same chat', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const target of ['chat-b', 'chat-a']) {
    const sse = server(), h = harness();
    const send = globalThis.fetch;
    let ack;
    globalThis.fetch = (path, init) => path === '/api/chat/supplement'
      ? new Promise(resolve => { ack = resolve; }) : send(path, init);
    h.chat().composer = 'first';
    const first = h.send();
    await flush();
    h.chat().composer = 'only for A';
    const amendment = h.send();
    await flush();
    sse.send('done', { bootstrap: page() }); sse.close(); await first;
    h.view(target);
    h.chat().composer = 'second';
    const second = h.send();
    await flush();
    ack(new Response('{}', { status: 409 })); await amendment;
    sse.send('done', { bootstrap: page({ selected: target }) }); sse.close(); await second;
    t.mock.timers.tick(1); await flush();
    assert.deepEqual(sse.streams.map(s => [s.body.chatId, s.body.content]), [['chat-a', 'first'], [target, 'second']]);
    if (target !== 'chat-a') assert.equal(document.querySelector('[data-action="recover-chat-draft"]'), null);
    h.view('chat-a');
    const button = document.querySelector('[data-action="recover-chat-draft"]');
    assert.ok(button, 'the original chat exposes the pending amendment once');
    await h.click('recover-chat-draft', button.outerHTML);
    assert.equal(h.chat().composer, 'only for A');
    assert.equal(h.chat().recoveredDrafts.length, 0);
  }
});

test('SSE EOF preserves a newer draft and attachments, recovery appears only in the owner chat', async () => {
  const sse = server(), h = harness();
  const a = { id: 'a', title: 'A.png', kind: 'image' };
  const b = { id: 'b', title: 'B.png', kind: 'image' };
  Object.assign(h.chat(), { composer: 'A', composerAttachments: [a] });
  const first = h.send(); await flush();
  h.view('chat-b');
  h.state.bootstrap.activeChat.agentId = 'research';
  Object.assign(h.chat(), { composer: 'B', composerAttachments: [b] });
  sse.close(); await first;
  assert.equal(h.chat().composer, 'B');
  assert.deepEqual(h.chat().composerAttachments, [b]);
  assert.equal(h.chat().composerRetry, null);
  assert.equal(document.querySelector('[data-action="recover-chat-draft"]'), null);
  Object.assign(h.chat(), { composer: '', composerAttachments: [] });
  h.view('chat-a');
  await h.click('recover-chat-draft', document.querySelector('[data-action="recover-chat-draft"]').outerHTML);
  assert.equal(h.chat().composer, 'A');
  assert.deepEqual(h.chat().composerAttachments, [a]);
  assert.equal(h.chat().composerRetry.requestId, sse.streams[0].body.requestId);
  assert.equal(sse.streams.length, 1, 'recovery never sends a request');
  const retry = h.send(); await flush();
  assert.equal(sse.streams[1].body.requestId, sse.streams[0].body.requestId, 'different Agent in B cannot change the retry key of A');
  sse.send('done', { replayed: true }); sse.close(); await retry;
});

test('editing and clearing an attachment while a reply runs increments the revision even when the draft looks empty', async () => {
  const sse = server(), h = harness();
  h.chat().composer = 'original';
  const first = h.send(); await flush();
  h.chat().composerAttachments = [{ id: 'x', title: 'x' }];
  h.chat().composerAttachments = [];
  sse.close(); await first;
  assert.equal(h.chat().composer, '');
  assert.equal(h.chat().recoveredDrafts[0].composer, 'original');
});

test('background deltas update the original chat without repainting another chat or hiding approvals', async () => {
  const sse = server(), h = harness();
  h.chat().composer = 'A';
  const first = h.send(); await flush();
  h.view('chat-b');
  const before = h.renders();
  for (let i = 0; i < 32; i++) sse.send('delta', { delta: 'abc' });
  await flush();
  assert.equal(h.renders(), before);
  assert.equal(h.chat().streamingAssistantText, 'abc'.repeat(32));
  sse.send('tool_permission', { requestId: 'approval', toolId: 'pdf', args: {} });
  await flush();
  assert.equal(h.state.permissions.length, 1);
  assert.ok(h.renders() > before, 'approval still renders immediately');
  h.view('chat-a');
  assert.equal(document.querySelector('.is-streaming .message-bubble').textContent.trim(), 'abc'.repeat(32));
  sse.send('done', {}); sse.close(); await first;
});

test('a saved failure or partial reply never notifies completion or resends unused text', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const payload of [
    { assistantMessage: { role: 'assistant', metadata: { executionError: 'RATE_LIMIT' } } },
    { messageSaved: true, outcome: 'failed' }, { messageSaved: true, outcome: 'partial' },
    { messageSaved: true, outcome: 'needs_user' }, { messageSaved: true, assistantMessage:{metadata:{}} },
    { messageSaved: true, outcome:'completed', assistantMessage:{metadata:{completion:{outcome:'blocked'}}} },
    { outcome: 'interrupted' }, { outcome: 'cancelled' }, { messageSaved: false, outcome: 'completed' },
  ]) {
    let notices = 0;
    const sse = server(), h = harness({ completionSpy: () => notices++ });
    h.chat().composer = 'A';
    const first = h.send(); await flush();
    h.chat().composer = 'extra'; await h.send();
    sse.send('done', { ...payload, supplementRequiresReview:false, unusedSupplements: ['extra'], unusedSupplementIds: [sse.supplements[0].supplementId] });
    sse.close(); await first;
    t.mock.timers.tick(1); await flush();
    assert.equal(notices, 0);
    assert.equal(sse.streams.length, 1);
    assert.deepEqual(h.chat().recoveredDrafts.map(row => row.composer), ['extra']);
  }
});

test('committed result survives refresh failure, replay does not notify twice', async () => {
  let notices = 0;
  const sse = server(), h = harness({ completionSpy: () => notices++ });
  h.failRefresh(new Error('synthetic refresh failure'));
  for (const replayed of [false, true]) {
    h.chat().composer = 'question';
    const pending = h.send(); await flush();
    sse.send('done', { messageSaved: true, outcome: 'completed', replayed, bootstrapError: { code: 'BOOTSTRAP_UNAVAILABLE' } });
    sse.close(); await pending;
    assert.equal(notices, 1);
    assert.equal(h.chat().composerRetry, null);
    assert.equal(h.chat().composer, '');
  }
});

test('a new draft or chat selection prevents even an acknowledged unused follow-up from being sent automatically', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const target of ['chat-a', 'chat-b']) {
    const sse = server(), h = harness();
    h.chat().composer = 'original';
    const first = h.send(); await flush();
    h.chat().composer = 'extra'; await h.send();
    sse.send('done', { outcome:'completed', supplementRequiresReview:false, unusedSupplements: ['extra'], unusedSupplementIds: [sse.supplements[0].supplementId] });
    sse.close(); await first;
    if (target === 'chat-b') h.view(target);
    else h.chat().composer = '/task my unsent command';
    t.mock.timers.tick(1); await flush();
    assert.equal(sse.streams.length, 1);
    assert.equal(h.chat().composer, target === 'chat-b' ? '' : '/task my unsent command');
    if (target === 'chat-b') {
      assert.equal(h.chat().recoveredDrafts.length, 0);
      h.view('chat-a');
    }
    assert.equal(h.chat().draftOwner, 'chat-a');
    assert.equal(h.chat().recoveredDrafts[0].composer, 'extra');
  }
});

for (const visible of [false, true]) {
  test('lost final event preserves request identity and reconciles a delayed amendment, saved reply visible = ' + visible, async () => {
    const sse = server(), h = harness();
    const send = globalThis.fetch;
    let ack, supplementId;
    globalThis.fetch = (path, init) => {
      if (path !== '/api/chat/supplement') return send(path, init);
      supplementId = JSON.parse(init.body).supplementId;
      return new Promise(resolve => { ack = resolve; });
    };
    const attachment = { id:'a', title:'file', kind:'file' };
    Object.assign(h.chat(), { composer:'save file', composerAttachments:[attachment] });
    const first = h.send(); await flush();
    const original = sse.streams[0].body;
    h.chat().composer = 'add appendix';
    const extra = h.send(); await flush();
    assert.ok(supplementId);
    if (visible) h.state.bootstrap.activeChat.messages.push(message('saved', 'assistant', 'saved', {
      metadata:{turnRequestId:original.requestId, usedSupplementIds:[supplementId]},
    }));
    sse.close(); await first;
    assert.ok(h.refreshes());
    ack(new Response('{}', { status:200 })); await extra;
    assert.equal(sse.streams.length, 1);
    if (!visible) {
      assert.equal(h.chat().composer, 'save file');
      assert.deepEqual(h.chat().composerAttachments, [attachment]);
      assert.deepEqual(h.chat().recoveredDrafts.map(r => r.composer), ['add appendix']);
      h.state.bootstrap.settings.activeMode = 'code';
      h.state.bootstrap.activeChat.agentId = 'research';
      const retry = h.send(); await flush();
      assert.deepEqual(sse.streams[1].body, original);
      sse.send('done', {replayed:true, messageSaved:true, usedSupplementIds:[supplementId]});
      sse.close(); await retry;
    }
    assert.equal(h.chat().composer, '');
    assert.equal(h.chat().composerRetry, null);
    assert.equal(h.chat().recoveredDrafts.length, 0, 'the saved supplement must never reappear');
  });
}

test('an acknowledged automatic follow-up keeps its own request ID through a second disconnect', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const sse = server(), h = harness();
  h.chat().composer = 'first turn';
  const first = h.send(); await flush();
  h.chat().composer = 'save the report'; await h.send();
  sse.send('done', {outcome:'completed',supplementRequiresReview:false,unusedSupplements:['save the report'], unusedSupplementIds:[sse.supplements[0].supplementId]});
  sse.close(); await first;
  t.mock.timers.tick(1); await flush();
  assert.equal(sse.streams.length, 2);
  const followUp = sse.streams[1].body;
  assert.notEqual(followUp.requestId, sse.streams[0].body.requestId);
  sse.close(); await flush();
  assert.equal(h.chat().sending, false);
  assert.equal(h.chat().composer, 'save the report');
  assert.equal(h.chat().composerRetry.requestId, followUp.requestId);
  assert.equal(h.chat().recoveredDrafts.length, 0);
  const resend = h.send(); await flush();
  assert.deepEqual(sse.streams[2].body, followUp);
  sse.send('done', {replayed:true, messageSaved:true}); sse.close(); await resend;
  t.mock.timers.tick(1); await flush();
  assert.equal(new Set(sse.streams.map(r => r.body.requestId)).size, 2);
  assert.equal(h.chat().composerRetry, null);
});

for (const extra of [{teamPlan:{members:['research'],mode:'sequential'}},
  {imageTask:{action:'generate', count:2, references:[], retryOf:'image-job'}}]) {
  test('manual recovery replays prepared ' + Object.keys(extra)[0] + ' with the original payload', async t => {
    t.after(() => consumeImageTask());
    const sse = server(), h = harness();
    const first = h.feature.sendMessage({chatId:'chat-a',content:'finish the task',...extra});
    await flush();
    const original = sse.streams[0].body;
    h.chat().composer = 'new draft';
    sse.close(); await first;
    assert.equal(h.chat().composer,'new draft');
    h.chat().composer = '';
    if (!extra.imageTask) await h.click('recover-chat-draft', document.querySelector('[data-action="recover-chat-draft"]').outerHTML);
    h.state.bootstrap.settings.activeMode = 'code';
    const resend = extra.imageTask
      ? h.click('restart-interrupted-send', document.querySelector('[data-retry-mode="resume"]').outerHTML)
      : h.send();
    await flush();
    assert.deepEqual(sse.streams[1].body, original);
    sse.close(); await resend;
    h.chat().composer = 'changed task';
    if (extra.teamPlan) {
      const proto = dom.window.HTMLDialogElement.prototype, show = proto.showModal;
      proto.showModal = function(){this.open = true;};
      t.after(() => { if (show) proto.showModal = show; else delete proto.showModal; });
    }
    const changed = h.send(); await flush();
    if (extra.teamPlan) {
      assert.equal(sse.streams.length, 2);
      const dialog = document.querySelector('dialog[open]');
      assert.match(dialog.textContent, /重复计费/);
      dialog.querySelector('[type=submit]').click();
      await flush();
    }
    assert.notEqual(sse.streams[2].body.requestId, original.requestId);
    assert.equal(sse.streams[2].body.teamPlan, undefined);
    sse.send('done', {}); sse.close(); await changed;
  });
}

test('the team button replays the recovered request only for an unchanged team', async t => {
  const proto=dom.window.HTMLDialogElement.prototype;
  const show=proto.showModal;
  proto.showModal=function(){this.open=true;};
  t.after(()=>{if(show)proto.showModal=show;else delete proto.showModal;});
  for (const member of ['research', 'editor']) {
    const h = harness(), sse = server();
    const run = id => h.click('run-chat-team', '<section data-team-scope><input name="team-member" checked value="' + id + '"></section>');
    h.chat().composer = 'save our draft';
    const first = run('research'); await flush();
    const original = sse.streams[0].body;
    sse.close(); await first;
    assert.equal(h.chat().composerRetry.requestId, original.requestId);
    const second = run(member); await flush();
    if (member !== 'research') {
      assert.equal(sse.streams.length, 1);
      const dialog = document.querySelector('dialog[open]');
      assert.match(dialog.textContent, /重复计费/);
      dialog.querySelector('[type=submit]').click();
      await flush();
    }
    if (member === 'research') assert.deepEqual(sse.streams[1].body, original);
    else {
      assert.notEqual(sse.streams[1].body.requestId, original.requestId);
      assert.deepEqual(sse.streams[1].body.teamPlan.members, [member]);
    }
    sse.send('done', {messageSaved:true}); sse.close(); await second;
    assert.equal(h.chat().composerRetry, null);
  }
});

for (const extra of [{teamPlan:{members:['research'],mode:'sequential'}},
  {imageTask:{action:'generate', count:2, references:[], retryOf:'image-job'}}]) {
  test('explicit restart changes only the ID of the interrupted '+Object.keys(extra)[0], async t => {
    t.after(() => consumeImageTask());
    const sse = server(), h = harness();
    const first = h.feature.sendMessage({chatId:'chat-a',content:'finish the task',...extra});
    await flush();
    const original = sse.streams[0].body;
    sse.send('error',{code:'REQUEST_INTERRUPTED'});
    await first;
    if (!extra.imageTask) await h.click('recover-chat-draft', document.querySelector('[data-action="recover-chat-draft"]').outerHTML);
    h.state.bootstrap.settings.activeMode = 'code';
    const button = document.querySelector(extra.imageTask ? '[data-retry-mode="new"]' : '[data-action="restart-interrupted-send"]');
    const restart = h.click('restart-interrupted-send', button.outerHTML); await flush();
    const next = sse.streams[1].body;
    sse.send('done',{}); sse.close(); await restart;
    assert.notEqual(next.requestId, original.requestId);
    assert.equal(sse.streams[1].headers['x-melo-replay-only'],undefined);
    assert.deepEqual({...next, requestId:original.requestId}, original);
  });
}

for (const flag of [true, undefined]) test('an unused supplement requires explicit permission to continue, review flag '+flag, async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const sse = server(), h = harness();
  h.chat().composer = '不要联网，只根据我提供的材料写建议';
  const first = h.send(); await flush();
  const extra = '再补充今天墨尔本天气';
  h.chat().composer = extra; await h.send();
  sse.send('done',{outcome:'completed',supplementRequiresReview:flag,usedSupplementIds:[],unusedSupplements:[extra],
    unusedSupplementIds:[sse.supplements[0].supplementId]});
  sse.close(); await first;
  t.mock.timers.tick(1); await flush();
  assert.equal(sse.streams.length,1);
  assert.equal(h.chat().recoveredDrafts.length,1);
  assert.ok(h.chat().recoveredDrafts[0].composer.includes(extra));
});

test('oversize supplement stays in the editor and never submits a truncated instruction', async () => {
  const sse = server(), h = harness();
  h.chat().composer = 'first';
  const first = h.send(); await flush();
  const extra = 'a'.repeat(4000)+'不要联网';
  h.chat().composer = extra; await h.send();
  sse.send('done',{}); sse.close(); await first;
  assert.equal(sse.supplements.length,0);
  assert.equal(h.chat().composer, extra);
});

test('server rejection at the cumulative limit keeps exactly one complete draft without a follow-up',async()=>{
  const sse=server({supplementStatus:413}), h=harness();
  h.chat().composer='first';
  const first=h.send(); await flush();
  const extra='a'.repeat(3995)+'不要联网';
  h.chat().composer=extra; await h.send();
  assert.equal(h.chat().composer,extra);
  sse.send('done',{messageSaved:true,outcome:'completed',supplementRequiresReview:false,usedSupplementIds:[]});
  sse.close(); await first;
  assert.equal(sse.streams.length,1);
  assert.equal(h.chat().composer,extra);
  assert.equal(h.chat().recoveredDrafts.length,0);
});

test('a replayed completion never starts another paid continuation, even with the same verified context', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const sse = server(), h = harness();
  h.chat().composer = 'first';
  const first = h.send(); await flush();
  h.chat().composer = 'confirm this'; await h.send();
  sse.complete({replayed:true, usedSupplementIds:[], unusedSupplements:['confirm this'],
    unusedSupplementIds:[sse.supplements[0].supplementId]});
  sse.close(); await first; t.mock.timers.tick(1); await flush();
  assert.equal(sse.streams.length, 1);
  assert.deepEqual(h.chat().recoveredDrafts.map(d => d.composer), ['confirm this']);
});

test('a late capacity refusal cannot overwrite the next question or duplicate the parked note', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const sse = server(), h = harness(), original = globalThis.fetch;
  let refuse;
  globalThis.fetch = (url,opts) => url === '/api/chat/supplement'
    ? new Promise(resolve => { refuse = resolve; }) : original(url,opts);
  h.chat().composer = 'first';
  const first = h.send(); await flush();
  h.chat().composer = 'do not search';
  const note = h.send(); await flush();
  sse.complete({usedSupplementIds:[],unusedSupplementIds:[]}); sse.close(); await first;
  h.chat().composer = 'new question';
  const next = h.send(); await flush();
  refuse({ok:false,status:413}); await note;
  sse.complete(); sse.close(); await next; t.mock.timers.tick(1); await flush();
  assert.deepEqual(sse.streams.map(row => row.body.content), ['first','new question']);
  assert.deepEqual(h.chat().recoveredDrafts.map(d => d.composer), ['do not search']);
  assert.equal(h.chat().pendingTurns.size, 0);
});

for (const late of [false,true]) test('a capacity gap never dispatches its successor on its own, late refusal = '+late, async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const sse=server(), h=harness(), fetch=globalThis.fetch, posts=[];
  globalThis.fetch=(path,init)=>path==='/api/chat/supplement'
    ? new Promise(resolve=>posts.push({resolve,...JSON.parse(init.body)})) : fetch(path,init);
  h.chat().composer='first'; const first=h.send(); await flush();
  h.chat().composer='不要联网'; const one=h.send(); await flush();
  h.chat().composer='查天气'; const two=h.send(); await flush();
  assert.equal(posts[1].afterId,posts[0].supplementId);
  posts[1].resolve({ok:false,status:409}); await two;
  if (!late) { posts[0].resolve({ok:false,status:413}); await one; }
  sse.complete({messageSaved:true,usedSupplementIds:[],unusedSupplementIds:[]});
  sse.close(); await first;
  if (late) { posts[0].resolve({ok:false,status:413}); await one; }
  t.mock.timers.tick(1); await flush();
  assert.deepEqual(sse.streams.map(v=>v.body.content),['first']);
  const drafts=[h.chat().composer,...h.chat().recoveredDrafts.map(v=>v.composer)].filter(Boolean);
  assert.equal(drafts.join('\n'),'不要联网\n查天气');
  assert.equal(h.chat().pendingTurns.size,0);
});

test('a terminal unused-ID before HTTP acknowledgement still respects a newer draft',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const sse=server(), h=harness(), fetch=globalThis.fetch;
  let ack,id;
  globalThis.fetch=(path,init)=>path==='/api/chat/supplement'
    ? new Promise(resolve=>{ack=resolve;id=JSON.parse(init.body).supplementId;}) : fetch(path,init);
  h.chat().composer='first'; const first=h.send(); await flush();
  h.chat().composer='old'; const post=h.send(); await flush();
  sse.complete({messageSaved:true,usedSupplementIds:[],unusedSupplementIds:[id],unusedSupplements:['old']});
  sse.close(); await first;
  h.chat().composer='newer';
  t.mock.timers.tick(1); await flush();
  ack({ok:true,status:200});await post;
  assert.equal(sse.streams.length,1);
  assert.equal(h.chat().composer,'newer');
  assert.deepEqual(h.chat().recoveredDrafts.map(d=>d.composer),['old']);
});

for(const fault of ['unsaved','contradictory','wrong-text']) test('a disputed receipt cannot consume or resend a note: '+fault,async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const sse=server(),h=harness();
  h.chat().composer='first'; const first=h.send(); await flush();
  h.chat().composer='keep'; await h.send();
  const id=sse.supplements[0].supplementId;
  sse.complete({messageSaved:fault!=='unsaved', usedSupplementIds:fault==='wrong-text'?[]:[id],
    unusedSupplementIds:fault==='unsaved'?[]:[id],unusedSupplements:fault==='unsaved'?[]:[fault==='wrong-text'?'other':'keep']});
  sse.close(); await first; t.mock.timers.tick(1); await flush();
  assert.equal(sse.streams.length,1);
  assert.deepEqual([h.chat().composer,...h.chat().recoveredDrafts.map(d=>d.composer)].filter(Boolean),['keep']);
});

test('an automatic continuation and its exact replay are bound to the original user turn',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const sse=server(), h=harness();
  h.chat().composer='first'; const first=h.send(); await flush();
  h.chat().composer='extra'; await h.send();
  sse.complete({messageSaved:true,usedSupplementIds:[],unusedSupplementIds:[sse.supplements[0].supplementId],unusedSupplements:['extra']});
  sse.close(); await first; t.mock.timers.tick(1); await flush();
  const sent=sse.streams[1].body;
  assert.equal(sent.continuationOf,sse.streams[0].body.requestId);
  sse.close(); await flush(); await flush();
  assert.equal(h.chat().composer,'extra');
  const retry=h.send();await flush();
  assert.deepEqual(sse.streams[2].body,sent);
  sse.complete({replayed:true});sse.close();await retry;
});

test('a bad unused entry never revives its independently saved predecessor',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const sse=server(),h=harness();
  h.chat().composer='first'; const first=h.send(); await flush();
  h.chat().composer='already applied';await h.send();
  h.chat().composer='review this';await h.send();
  const [used,unused]=sse.supplements;
  sse.complete({messageSaved:true,usedSupplementIds:[used.supplementId],
    unusedSupplementIds:[unused.supplementId],unusedSupplements:['wrong note']});
  sse.close(); await first; t.mock.timers.tick(1);await flush();
  assert.equal(sse.streams.length,1);
  assert.deepEqual(h.chat().recoveredDrafts.map(d=>d.composer),['review this']);
});

test('a stale replay after a lost continuation can be recovered without its obsolete target',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const sse=server(),h=harness();
  h.chat().composer='first';const first=h.send();await flush();
  h.chat().composer='/task literal';await h.send();
  sse.complete({usedSupplementIds:[],unusedSupplementIds:[sse.supplements[0].supplementId],unusedSupplements:['/task literal']});
  sse.close();await first;t.mock.timers.tick(0);await flush();
  sse.close();await flush();await flush();
  const retry=h.send();await flush();
  assert.deepEqual(sse.streams[2].body,sse.streams[1].body);
  sse.send('error',{code:'CONTINUATION_CHANGED'});sse.close();await retry;
  assert.equal(h.chat().composerRetry,null);
  assert.equal(h.chat().composer,'');
  await h.click('recover-chat-draft');
  assert.equal(h.chat().composer,'/task literal');
  const manual=h.send();await flush();
  assert.equal(sse.streams[3].body.continuationKey,undefined);
  assert.equal(sse.streams[3].body.continuationOf,undefined);
  assert.notEqual(sse.streams[3].body.requestId,sse.streams[2].body.requestId);
  sse.complete();sse.close();await manual;
});

test('an interrupted paid request keeps its warning across repeated in-progress responses',async t=>{
  const {handleImageInput}=await import('../../imageControls.js');
  const proto=dom.window.HTMLDialogElement.prototype,show=proto.showModal;
  proto.showModal=function(){this.open=true;};
  t.after(()=>{if(show)proto.showModal=show;else delete proto.showModal;});
  const sse=server(),h=harness();
  h.chat().composer='paid job';
  restoreImageTask({references:[],count:2});
  const first=h.send();await flush();sse.close();await first;
  for(const code of ['REQUEST_IN_PROGRESS','REQUEST_IN_PROGRESS']){
    const retry=h.send();await flush();
    assert.deepEqual(sse.streams.at(-1).body,sse.streams[0].body);
    sse.send('error',{code});sse.close();await retry;
    assert.equal(h.chat().composerRetry.interrupted,true);
  }
  handleImageInput({dataset:{imageTask:'count'},value:'5'});
  const changed=h.send();await flush();
  assert.equal(sse.streams.length,3);
  const dialog=document.querySelector('dialog[open]');
  assert.match(dialog.textContent,/重复计费/);
  dialog.querySelector('[type=button]').click();await changed;
  assert.equal(h.chat().composerRetry.interrupted,true);
  assert.equal(sse.streams.length,3);
});

const sent = sse => sse.streams.filter(row => row.url === '/api/chat/send/stream');
/** The run starts, tells what `events` say, and the window loses it for good: also reading it again fails. */
async function loseRun(sse, sending, events = []) {
  sse.send('started', { requestId: sent(sse).at(-1).body.requestId, runId: 'run-1' });
  for (const [event, payload] of events) sse.send(event, payload);
  sse.close(); await flush();
  sse.close(); await sending;
}

test('changing only a paid prompt requires confirmation even after the image options were cleared',async t=>{
  const proto=dom.window.HTMLDialogElement.prototype,show=proto.showModal;
  proto.showModal=function(){this.open=true;};
  t.after(()=>{if(show)proto.showModal=show;else delete proto.showModal;});
  for(const kind of ['image','reset','team','natural','inferred']){
    const sse=server(),h=harness();
    const revised=kind==='natural'?'生成三张海报':'revised prompt';
    h.chat().composer=kind==='natural'?'生成两张海报':'paid job';
    if(kind==='image'||kind==='reset')restoreImageTask({references:[],count:2});
    const send=()=>kind==='team'?sendWithTeam(h,'research'):h.send();
    const first=send();await flush();
    if(kind==='natural'||kind==='inferred')await loseRun(sse,first,kind==='inferred'?[['image_task_resolved',{action:'edit',count:2}]]:[]);
    else{sse.close();await first;}
    if(kind==='reset')(await import('../../imageControls.js')).clearImageTask();
    if(kind==='natural')assert.equal(sent(sse)[0].body.imageTask,undefined);
    h.chat().composer=revised;
    for(const accept of [false,true]){
      const attempt=send();await flush();
      assert.equal(sent(sse).length,1,kind);
      const dialog=document.querySelector('dialog[open]');
      assert.match(dialog.textContent,/重复计费/);
      dialog.querySelector(accept?'[type=submit]':'[type=button]').click();
      await flush();
      if(!accept){
        await attempt;assert.equal(sent(sse).length,1);
        assert.equal(h.chat().composer,revised);
        continue;
      }
      assert.equal(sent(sse).length,2);
      assert.notEqual(sent(sse)[1].body.requestId,sent(sse)[0].body.requestId);
      assert.equal(sent(sse)[1].body.content,revised);
      if(kind==='image')assert.equal(sent(sse)[1].body.imageTask.count,2);
      if(kind==='team')assert.deepEqual(sent(sse)[1].body.teamPlan.members,['research']);
      sse.send('done');sse.close();await attempt;
    }
  }
});

for (const cause of ['stop','server-abort','model-error']) test('paid attempt preserves one recoverable identity after ' + cause, async t => {
  t.after(() => consumeImageTask());
  t.mock.timers.enable({apis:['setTimeout']});
  const sse = server(), h = harness();
  h.chat().composer = 'paid job';
  restoreImageTask({references:[], count:2});
  const first = h.send(); await flush();
  const original = sse.streams[0].body;
  if (cause === 'stop') await h.click('stop-send');
  else if (cause === 'server-abort') sse.send('aborted',{});
  else sse.send('error',{code:'MODEL_ERROR'});
  await first;
  if (cause === 'stop') {
    assert.equal(h.chat().composer,'');
    assert.equal(h.chat().recoveredDrafts.length,1);
    assert.deepEqual(h.errors,[]);
    await h.click('recover-chat-draft');
  }
  assert.equal(h.chat().composerRetry?.interrupted,true);
  assert.equal(h.chat().composerRetry.requestId,original.requestId);
  t.mock.timers.tick(2600); await flush();
  assert.equal(sse.streams.length,1);
  const retry = h.send(); await flush();
  assert.deepEqual(sse.streams[1].body,original);
  assert.equal(sse.streams[0].headers['x-melo-replay-only'],undefined);
  assert.equal(sse.streams[1].headers['x-melo-replay-only'],'1');
  h.chat().composer = 'separate note'; await h.send();
  assert.equal(sse.supplements.length,0);
  sse.complete({replayed:true}); sse.close(); await retry;
  assert.deepEqual(h.chat().recoveredDrafts.map(d=>d.composer), ['separate note']);
});

test('a malformed save marker cannot authorize a paid continuation', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const sse = server(), h = harness();
  h.chat().composer = 'first';
  const first = h.send(); await flush();
  h.chat().composer = 'extra'; await h.send();
  sse.complete({messageSaved:'false',usedSupplementIds:[],unusedSupplements:['extra'],
    unusedSupplementIds:[sse.supplements[0].supplementId]});
  sse.close(); await first;
  t.mock.timers.tick(1); await flush();
  assert.equal(sse.streams.length,1);
  assert.deepEqual(h.chat().recoveredDrafts.map(d=>d.composer),['extra']);
});

test('changing a missing-image count after disconnect needs consent and preserves the unrelated editor', async t => {
  const proto = dom.window.HTMLDialogElement.prototype, show = proto.showModal;
  proto.showModal = function(){this.open=true;};
  t.after(()=>{if(show)proto.showModal=show;else delete proto.showModal;});
  const sse=server(), h=harness();
  h.chat().composer='different task';
  const task = {action:'generate',count:2,retryOf:'partial-job'};
  const dispatch = () => h.feature.sendMessage({chatId:'chat-a',content:'fill gaps',imageTask:task});
  const first = dispatch(); await flush(); sse.close(); await first;
  const original = sse.streams[0].body;
  task.count=3;
  for (const choice of ['button','submit']) {
    const changed = dispatch(); await flush();
    assert.equal(sse.streams.length,1);
    const dialog = document.querySelector('dialog[open]');
    assert.match(dialog.textContent,/重复计费/);
    dialog.querySelector('[type='+choice+']').click(); await flush();
    if (choice === 'submit') {
      assert.notEqual(sse.streams[1].body.requestId,original.requestId);
      assert.equal(sse.streams[1].body.imageTask.count,3);
      assert.equal(sse.streams[1].headers['x-melo-replay-only'],undefined);
      sse.complete(); sse.close();
    }
    await changed;
    assert.equal(h.chat().composer,'different task');
  }
});

for (const issue of ['wrong-used-id','persisted-ban']) test('a disputed durable receipt holds the supplement ' + issue,async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const sse=server(), h=harness();
  h.chat().composer='first';
  const first=h.send(); await flush();
  h.chat().composer='keep'; await h.send();
  const id=sse.supplements[0].supplementId;
  const claimed=issue==='wrong-used-id';
  sse.complete({messageSaved:true,usedSupplementIds:claimed?[id]:[],unusedSupplementIds:claimed?[]:[id],
    unusedSupplements:claimed?[]:['keep'],assistantMessage:{metadata:{usedSupplementIds:[],supplementRequiresReview:!claimed}}});
  sse.close(); await first;
  t.mock.timers.tick(1); await flush();
  assert.equal(sse.streams.length,1);
  assert.deepEqual(h.chat().recoveredDrafts.map(d=>d.composer),['keep']);
});

test('a turn cut off before the service said whether it makes a picture needs confirmation in any language; once it said no, none',async t=>{
  const proto = dom.window.HTMLDialogElement.prototype, show = proto.showModal;
  proto.showModal = function(){this.open=true;};
  t.after(()=>{if(show)proto.showModal=show;else delete proto.showModal;});
  for (const content of ['Dibuja un faro', '駅を描いて', '나무를 그려줘', 'Dibújame una vela', 'Doodle a lighthouse', 'Cambia el fondo de la foto', '写真の背景を変えて', '사진 배경을 바꿔']) {
    const sse = server(), h = harness();
    h.chat().composer = content;
    const first = h.send(); await flush();
    const original = sent(sse)[0].body;
    await loseRun(sse, first);
    assert.equal(original.imageTask,undefined);
    assert.equal(h.chat().composerRetry.imageRisk,true,content);
    const replay = h.send(); await flush();
    assert.deepEqual(sent(sse)[1].body,original,content);
    sse.close(); await replay;
    const revised = content + ' 2';
    h.chat().composer = revised;
    for (const accept of [false,true]) {
      const send = h.send(); await flush();
      assert.equal(sent(sse).length,2,content);
      const dialog = document.querySelector('dialog[open]');
      assert.match(dialog.textContent,/重复计费/);
      dialog.querySelector(accept?'[type=submit]':'[type=button]').click();
      await flush();
      if (!accept) {
        await send;
        assert.equal(sent(sse).length,2);
        assert.equal(h.chat().composer,revised);
        assert.equal(h.chat().composerRetry.imageRisk,true);
      } else {
        assert.equal(sent(sse).length,3);
        assert.notEqual(sent(sse)[2].body.requestId,original.requestId);
        assert.equal(sent(sse)[2].body.content,revised);
        sse.send('done'); sse.close(); await send;
      }
    }
  }
  const sse = server(), h = harness();
  h.chat().composer = '生成图片要怎么写接口？';
  const first = h.send(); await flush();
  await loseRun(sse, first, [['image_task_resolved', { action: 'none' }]]);
  h.chat().composer = '换个问法';
  const second = h.send(); await flush();
  assert.equal(document.querySelector('dialog[open]'), null); assert.equal(sent(sse).length, 2);
  sse.send('done'); sse.close(); await second;
});

test('the thread follows its end until the user moves up; content that grows below is not a move', async () => {
  const h = harness({ bootstrap: page({ chats: [chat('chat-a', [message('m1', 'user', 'hello')])] }) }), view = document.createElement('div');
  const scrolled = fields => {
    for (const [name, value] of Object.entries(fields)) Object.defineProperty(view, name, { value, configurable: true });
    h.feature.updateThreadAutoFollow(view);
    return h.chat().threadAutoFollow;
  };
  assert.equal(scrolled({ clientHeight: 400, scrollHeight: 1000, scrollTop: 600 }), true);
  assert.equal(scrolled({ scrollHeight: 2000 }), true, 'a long answer arrived before the scroll was reported');
  assert.equal(scrolled({ scrollTop: 300 }), false);
  assert.equal(scrolled({ scrollTop: 700 }), false, 'on the way down, not there yet');
  assert.equal(scrolled({ scrollTop: 1590 }), true);
});

test('a shorter streaming placeholder can clamp the bottom before its scroll event arrives', () => {
  const h = harness(), view = document.querySelector('.thread-scroll-region');
  const place = (top, max) => {
    for (const [name, value] of Object.entries({ scrollTop: top, clientHeight: 400, scrollHeight: 400 + max })) {
      Object.defineProperty(view, name, { value, configurable: true });
    }
  };
  place(287, 287);
  h.feature.updateThreadAutoFollow(view);
  // The browser clamps scrollTop while removing a placeholder. The first
  // scroll event only arrives after the long message has been rendered.
  place(263, 263);
  h.feature.captureThreadBeforeRender();
  place(263, 1735);
  h.feature.updateThreadAutoFollow(view);
  assert.equal(h.chat().threadAutoFollow, true);
  // The same upward distance with room below is a real move, even if
  // another render happens before the event reaches the listener.
  place(239, 1735);
  h.feature.captureThreadBeforeRender();
  place(239, 2100);
  h.feature.updateThreadAutoFollow(view);
  assert.equal(h.chat().threadAutoFollow, false);
});

test('an unfinished attachment stays visible in Runs and can restore its approval without re-sending', async () => {
  const h=harness(), sse=server();
  const run={chatId:'chat-a',requestId:'waiting',runId:'running-1',status:'waiting',startedAt:1};
  const prompt={requestId:'still-open',toolId:'file_edit',args:{}};
  h.feature.followRuns([run]); await flush();
  sse.send('started',run);sse.send('tool_permission',prompt);await flush();
  assert.equal(h.state.permissions.length,1);
  sse.close();await flush(15);
  assert.equal(h.feature.endedHere(run.requestId),false);
  h.feature.followRuns([run]);await flush();
  assert.equal(sse.streams.length,2);
  assert.ok(sse.streams.every(s=>s.url.startsWith('/api/runs/stream?')));
  sse.send('started',run);sse.send('tool_permission',prompt);await flush();
  assert.deepEqual(h.state.permissions.map(x=>x.requestId),['still-open']);
  sse.send('tool_permission_closed',{requestId:prompt.requestId});await flush();
  assert.equal(h.state.permissions.length,0);
  sse.complete(run);sse.close();await flush(12);
  assert.equal(h.feature.endedHere(run.requestId),true);
});

test('a send whose first rejoin also breaks follows the live request and retires only its literal draft', async () => {
  for (const editing of [false,true]) {
    const h=harness(),sse=server();
    h.chat().composer='original';
    const sending=h.send();await flush();
    const run={chatId:'chat-a',requestId:sse.streams[0].body.requestId,runId:'active',startedAt:1,status:'running'};
    sse.send('started',run);sse.close();await flush();
    sse.streams.at(-1).controller.error(new TypeError('offline'));
    await sending;
    assert.equal(h.feature.endedHere(run.requestId),false);
    if (editing) h.chat().composer='my new draft';
    h.feature.followRuns([run]);await flush();
    assert.equal(sse.streams.length,3);
    assert.equal(sse.streams.filter(s=>s.body).length,1);
    sse.send('started',run);sse.complete({...run,messageSaved:true});sse.close();await flush(20);
    assert.equal(h.chat().composer,editing ? 'my new draft':'');
    assert.equal(h.chat().recoveredDrafts.length,0);
    h.feature.followRuns([run]);await flush();assert.equal(sse.streams.length,3);
  }
});

test('a batch that would truncate image attachments leaves the existing draft intact',async()=>{
  const h=harness();
  const original=Array.from({length:7},(_,i)=>({id:'item'+i,kind:'image',url:'data:image/png;base64,AQ=='}));
  h.chat().composerAttachments=original;
  const file=new dom.window.File(['%PDF-1'], 'photo.pdf',{type:'application/pdf'});
  const pick=files=>h.feature.handleComposerFileChange({id:'composer-attachment-input',files});
  await pick([file,file]);
  assert.deepEqual(h.chat().composerAttachments,original);
  assert.match(h.errors.at(-1),/8/);
  await pick([file]);
  assert.equal(h.chat().composerAttachments.length,8);
});

test('text stream paints the first readable revision immediately and folds a burst into one frame', async t => {
  const sse = server(), h = harness();
  const oldRaf = globalThis.requestAnimationFrame;
  const frames = [];
  t.after(() => { globalThis.requestAnimationFrame = oldRaf; });
  h.chat().composer = 'Compare the two observations';
  const sending = h.send();
  await flush();
  const [{body,headers}] = sse.streams;
  assert.equal(headers['x-melo-text-stream'],'revisions-v1');
  sse.send('started',{requestId:body.requestId,runId:'r'});
  const send = (draftVersion, chunk) => sse.send('delta',{draftVersion,...chunk});
  const bubble = () => document.querySelector('.message-list .is-streaming .message-bubble')?.textContent.trim();
  send(1,{text:'A first, much longer draft.'});
  await flush();
  assert.equal(bubble(),'A first, much longer draft.');
  send(2,{text:'<tool_'});
  await flush();
  assert.equal(bubble(),'A first, much longer draft.','do not clear on a hidden fragment');
  send(2,{text:'修'});
  await flush();
  assert.equal(bubble(),'修','the latest readable version need not catch up in length');
  globalThis.requestAnimationFrame = fn => frames.push(fn);
  for (const delta of ['订','结','果']) send(2,{delta});
  await flush();
  assert.equal(frames.length,1);
  frames.shift()();
  assert.equal(bubble(),'修订结果');
  send(1,{text:'A stale longer answer must not replace the newer one.'});
  await flush();
  assert.equal(bubble(),'修订结果');
  send(2,{delta:'!'});
  await flush();
  const pending = frames.shift();
  assert.ok(pending);
  sse.send('reply_text',{text:'准',final:true});
  await flush();
  pending();
  send(3,{text:'late'});
  await flush();
  assert.equal(bubble(),'准','a queued paint and late data cannot change the final');
  globalThis.requestAnimationFrame = oldRaf;
  sse.complete({requestId:body.requestId,runId:'r'});sse.close();await sending;
});

test('closed answer rounds and an aborted request cannot repaint a draft', async t => {
  const sse = server(), h = harness();
  const oldRaf = globalThis.requestAnimationFrame;
  const frames = [];
  t.after(() => { globalThis.requestAnimationFrame = oldRaf; });
  h.chat().composer = 'Show the result when ready';
  const sending = h.send();
  await flush();
  sse.send('started',{requestId:sse.streams[0].body.requestId,runId:'r'});
  sse.send('delta',{draftVersion:1,text:'Checking sources'});
  sse.send('tool_calls_start',{calls:[]});
  sse.send('delta',{draftVersion:1,text:'stale after tool start'});
  await flush();
  assert.equal(h.chat().streamingAssistantText,'Checking sources');
  sse.send('tool_calls_done',{results:[]});
  sse.send('delta',{draftVersion:2,text:'Now'});
  await flush();
  assert.equal(h.chat().streamingAssistantText,'Now');
  globalThis.requestAnimationFrame = fn => frames.push(fn);
  sse.send('delta',{draftVersion:2,delta:'stale'});
  await flush();
  const late = frames.shift();
  assert.ok(late);
  h.chat().sendAbortController.abort();
  late();
  assert.equal(h.chat().streamingAssistantText,'Now');
  globalThis.requestAnimationFrame = oldRaf;
  await sending;
  assert.equal(h.chat().streamingAssistantText,'');
});
