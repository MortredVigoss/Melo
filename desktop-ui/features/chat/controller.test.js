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
const chat = (id, messages = [], extra = {}) => ({ id, title: `Chat ${id}`, agentId: 'main', mode: 'chat', projectId: null, messages, updatedAt: '2026-10-19T00:00:00.000Z', ...extra });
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
    assert.equal(url, '/api/chat/send/stream');
    const stream = { body, controller: null };
    streams.push(stream);
    const readable = new ReadableStream({ start(controller) { stream.controller = controller; } });
    init.signal?.addEventListener('abort', () => stream.controller.error(new DOMException('The operation was aborted.', 'AbortError')));
    return new Response(readable, { headers: { 'content-type': 'text/event-stream' } });
  };
  const current = () => streams.at(-1);
  return {
    streams, supplements,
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
    'add-link-attachment', 'cancel-voice-input', 'close-code-inspector', 'configure-voice-call', 'delete-active-chat', 'interrupt-voice-call', 'jump-to-topic', 'mute-voice-call', 'pick-composer-attachment', 'pick-slash-skill',
    'recover-chat-draft', 'remove-composer-attachment', 'restart-interrupted-send', 'run-chat-team', 'save-video-knowledge', 'scroll-thread-to-bottom',
    'select-chat-agent', 'speak-message', 'stop-chat-command', 'stop-send', 'thread-load-earlier', 'toggle-agent-selector', 'toggle-code-inspector', 'toggle-composer-attachment-menu',
    'toggle-voice-call', 'toggle-voice-input',
  ]);
  assert.deepEqual(Object.keys(h.feature.forms), ['composer']);
  for (const name of ['open-chat', 'new-chat', 'select-agent-profile', 'select-project', 'toggle-model-picker', 'toggle-chat-files']) {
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
  assert.deepEqual(sse.supplements, [{ chatId: 'chat-a', content: 'also mention costs', requestId: sse.streams[0].body.requestId, supplementId: sse.supplements[0].supplementId }]);
  assert.match(sse.supplements[0].supplementId, /^[a-f0-9-]{36}$/);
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
  assert.deepEqual(h.calls.map(([path]) => path), ['/api/tts/queue-clear', '/api/tts/speak-stop']);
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
  assert.equal(h.chat().composer, 'still typing', 'the newer draft must survive the failed send');
  assert.equal(h.errors.length, 1);
  const restore = document.querySelector('[data-action="recover-chat-draft"]').outerHTML;
  await h.click('recover-chat-draft', restore);
  assert.equal(h.chat().composer, 'still typing', 'even explicit recovery cannot overwrite the active draft');
  h.chat().composer = '';
  await h.click('recover-chat-draft', restore);
  assert.equal(h.chat().composer, 'first');
  assert.equal(h.chat().composerRetry.requestId, sse.streams[0].body.requestId);
  assert.equal(h.chat().recoveries.length, 1);
  h.chat().composer = '';
  await h.click('recover-chat-draft', document.querySelector('[data-action="recover-chat-draft"]').outerHTML);
  assert.equal(h.chat().composer, '补充：and second');
  assert.equal(h.chat().composerRetry, null);
  assert.equal(h.chat().recoveries.length, 0);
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
  await h.send();
  assert.deepEqual(sse.supplements, [{ chatId: 'chat-a', content: 'meant for b', requestId: sse.streams[0].body.requestId, supplementId: sse.supplements[0].supplementId }]);
  assert.ok(sse.supplements[0].supplementId);
  sse.send('done', {});
  sse.close();
  await sending;
});

test('createChat clears the draft and attachments only after the chat exists', async () => {
  const h = harness({ responses: { '/api/chats': new Error('offline') } });
  Object.assign(h.chat(), { composer: 'draft', composerAttachments: [{ id: 'private-file' }] });
  await assert.rejects(h.feature.createChat(), /offline/);
  assert.equal(h.chat().composerAttachments.length, 1);
  assert.equal(h.chat().composer, 'draft');
  h.context.api = null;
  const ok = harness({ responses: { '/api/chats': page({ marker: 'created' }) } });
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

test('chat files toggle is handled before the dispatch, synchronously', () => {
  const h = harness();
  document.querySelector('#app').innerHTML = '<details class="chat-files-panel"><summary data-action="toggle-chat-files">对话文件</summary></details>';
  const summary = document.querySelector('summary');
  let prevented = false;
  const event = { preventDefault: () => { prevented = true; } };
  assert.equal(h.feature.handleChatFilesToggle('toggle-chat-files', summary, event), true);
  assert.equal(prevented, true);
  assert.equal(summary.parentElement.open, true);
  assert.equal(h.chat().chatFilesOpen, true);
  assert.equal(h.feature.handleChatFilesToggle('open-chat', summary, event), false);
});

test('a task-scope card joins the permission queue with its tools and leaves it when the turn ends', async () => {
  const sse = server();
  const h = harness();
  h.chat().composer = 'save the plan';
  const sending = h.send();
  await flush();
  sse.send('tool_permission', { requestId: 'scope-1', kind: 'task_scope', toolIds: ['reminders_create', 'clipboard'], task: 'Save the plan', label: '执行成员', turnRequestId: 't1' });
  sse.send('tool_permission', { requestId: 'scope-1', kind: 'task_scope', toolIds: ['reminders_create'], task: 'Save the plan', label: '执行成员', turnRequestId: 't1' });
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
    assert.equal(h.chat().composer, '补充：only for A');
    assert.equal(h.chat().recoveries.length, 0);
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
  assert.equal(h.chat().recoveries[0].content, 'original');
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
    assert.deepEqual(h.chat().recoveries.map(row => row.content), ['补充：extra']);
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
    assert.equal(h.chat().recoveries[0].chatId, 'chat-a');
    assert.equal(h.chat().recoveries[0].content, 'extra');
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
      assert.deepEqual(h.chat().recoveries.map(r => r.content), ['补充：add appendix']);
      h.state.bootstrap.settings.activeMode = 'code';
      h.state.bootstrap.activeChat.agentId = 'research';
      const retry = h.send(); await flush();
      assert.deepEqual(sse.streams[1].body, original);
      sse.send('done', {replayed:true, messageSaved:true, usedSupplementIds:[supplementId]});
      sse.close(); await retry;
    }
    assert.equal(h.chat().composer, '');
    assert.equal(h.chat().composerRetry, null);
    assert.equal(h.chat().recoveries.length, 0, 'the saved supplement must never reappear');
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
  assert.equal(h.chat().composer, '');
  assert.equal(h.chat().recoveries.length, 1);
  await h.click('recover-chat-draft', document.querySelector('[data-action="recover-chat-draft"]').outerHTML);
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
    await h.click('recover-chat-draft', document.querySelector('[data-action="recover-chat-draft"]').outerHTML);
    h.state.bootstrap.settings.activeMode = 'code';
    const resend = h.send(); await flush();
    assert.deepEqual(sse.streams[1].body, original);
    sse.close(); await resend;
    h.chat().composer = 'changed task';
    const changed = h.send(); await flush();
    assert.notEqual(sse.streams[2].body.requestId, original.requestId);
    assert.equal(sse.streams[2].body.teamPlan, undefined);
    sse.send('done', {}); sse.close(); await changed;
  });
}

test('the team button replays the recovered request only for an unchanged team', async () => {
  for (const member of ['research', 'editor']) {
    const h = harness(), sse = server();
    const run = id => h.click('run-chat-team', '<section data-team-scope><input name="team-member" checked value="' + id + '"></section>');
    h.chat().composer = 'save our draft';
    const first = run('research'); await flush();
    const original = sse.streams[0].body;
    sse.close(); await first;
    await h.click('recover-chat-draft', document.querySelector('[data-action="recover-chat-draft"]').outerHTML);
    const second = run(member); await flush();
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
    await h.click('recover-chat-draft', document.querySelector('[data-action="recover-chat-draft"]').outerHTML);
    h.state.bootstrap.settings.activeMode = 'code';
    const restart = h.click('restart-interrupted-send'); await flush();
    const next = sse.streams[1].body;
    sse.send('done',{}); sse.close(); await restart;
    assert.notEqual(next.requestId, original.requestId);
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
  assert.equal(h.chat().recoveries.length,1);
  assert.ok(h.chat().recoveries[0].content.includes(extra));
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
  assert.equal(h.chat().recoveries.length,0);
});
