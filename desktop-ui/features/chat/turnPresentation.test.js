import test from 'node:test';
import assert from 'node:assert/strict';
import { createTurnPresentation, receiveTurnPresentation, turnLabel } from './turnPresentation.js';
import { streamApi } from './api.js';

test('transport acceptance is waiting, not evidence that generation has started', () => {
  const turn = createTurnPresentation('turn-1');
  receiveTurnPresentation(turn, 'started', { requestId: 'turn-1', runId: 'run-1' });
  assert.equal(turnLabel(turn), '已提交 · 等待响应');
  receiveTurnPresentation(turn, 'delta', { turnRequestId: 'turn-1' });
  assert.equal(turnLabel(turn), '正在回复');
  receiveTurnPresentation(turn, 'done', { requestId: 'other' });
  assert.equal(turn.phase, 'replying');
});

test('approval identity never replaces the chat request identity', () => {
  const turn = createTurnPresentation('turn-1');
  receiveTurnPresentation(turn, 'tool_permission', { requestId: 'approval-9', turnRequestId: 'turn-1', runId: 'run-1' });
  assert.equal(turn.requestId, 'turn-1');
  assert.equal(turn.runId, 'run-1');
  assert.equal(turnLabel(turn), '等待你的确认');
  receiveTurnPresentation(turn, 'tool_calls_done', { turnRequestId: 'turn-1' });
  assert.equal(turnLabel(turn), '正在思考');
  // 2026-11-10: a prompt the server closed (its own request id, like the prompt) ends the waiting
  // phase; one closed for another turn, or closed when the turn is not waiting, changes nothing.
  for (const [opened, closed] of [['tool_permission', 'tool_permission_closed'], ['capability_request', 'capability_request_closed']]) {
    receiveTurnPresentation(turn, opened, { requestId: 'approval-10', turnRequestId: 'turn-1' });
    receiveTurnPresentation(turn, closed, { requestId: 'approval-10', reason: 'timeout', turnRequestId: 'turn-2' });
    assert.equal(turnLabel(turn), '等待你的确认');
    receiveTurnPresentation(turn, closed, { requestId: 'approval-10', reason: 'timeout' });
    assert.equal(turnLabel(turn), '正在思考', closed);
    assert.equal(turn.requestId, 'turn-1');
  }
  receiveTurnPresentation(turn, 'delta', { turnRequestId: 'turn-1' });
  receiveTurnPresentation(turn, 'tool_permission_closed', { requestId: 'approval-10' });
  assert.equal(turnLabel(turn), '正在回复');
});

// The chat SSE client (features/chat/api.js, moved out of app.js in P2c) with
// a stubbed fetch.
async function stream(body) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  try {
    return await streamApi('/test');
  } finally {
    globalThis.fetch = realFetch;
  }
}

test('SSE disconnect without done is not treated as a successful reply', async () => {
  await assert.rejects(stream('event: delta\ndata: {"delta":"partial"}\n\n'), { code: 'STREAM_INTERRUPTED' });
});

test('SSE cancellation and interruption preserve backend execution semantics', async () => {
  await assert.rejects(stream('event: aborted\ndata: {}\n\n'), { name: 'AbortError' });
  await assert.rejects(stream('event: error\ndata: {"code":"REQUEST_INTERRUPTED","runId":"run-1"}\n\n'), error => error.code === 'REQUEST_INTERRUPTED' && error.runId === 'run-1');
  const payload = await stream('event: done\ndata: {"replayed":true,"runId":"run-1"}\n\n');
  assert.equal(payload.replayed, true);
});

// 2026-11-10 agent audit: the delivery check has its own phase while it runs.
test('a running delivery check is shown as checking and ends with its verdict', async () => {
  const { createTurnPresentation, receiveTurnPresentation, turnLabel } = await import('./turnPresentation.js');
  const turn = createTurnPresentation('request-1');
  receiveTurnPresentation(turn, 'started', {});
  receiveTurnPresentation(turn, 'delta', {});
  assert.equal(turnLabel(turn), '正在回复');
  receiveTurnPresentation(turn, 'execution_event', { kind: 'pipeline', id: 'goal-check:1', status: 'running' });
  assert.equal(turn.phase, 'checking'); assert.equal(turnLabel(turn), '正在核对回答');
  // Other stages and operations do not change the phase.
  receiveTurnPresentation(turn, 'execution_event', { kind: 'pipeline', id: 'model:2', status: 'running' });
  receiveTurnPresentation(turn, 'execution_event', { kind: 'operation', id: 'goal-check:1', status: 'completed' });
  assert.equal(turn.phase, 'checking');
  receiveTurnPresentation(turn, 'execution_event', { kind: 'pipeline', id: 'goal-check:1', status: 'completed' });
  assert.equal(turn.phase, 'thinking');
  // A verdict that arrives when the turn is in another phase leaves that phase alone.
  receiveTurnPresentation(turn, 'tool_calls_start', {});
  receiveTurnPresentation(turn, 'execution_event', { kind: 'pipeline', id: 'goal-check:2', status: 'failed' });
  assert.equal(turn.phase, 'tools');
  // A waiting approval and running tools still take precedence in the label.
  receiveTurnPresentation(turn, 'execution_event', { kind: 'pipeline', id: 'goal-check:3', status: 'running' });
  assert.equal(turnLabel(turn, { permission: true }), '等待你的确认');
  // An event of another turn is ignored.
  receiveTurnPresentation(turn, 'execution_event', { kind: 'pipeline', id: 'goal-check:3', status: 'completed', turnRequestId: 'request-2' });
  assert.equal(turn.phase, 'checking');
});

// Agent audit 2026-11-10: the banner's labels and the stream errors were
// returned as written and shown as returned, so every other interface language
// had them in Chinese. They are catalog keys now and both call sites translate.
test('the banner labels and the stream errors are translated where they are shown', async () => {
  const { TURN_LABELS, TURN_LABEL_FALLBACK, STREAM_ERRORS, STREAM_ERROR_FALLBACK, turnLabel, chatStreamError } = await import('./turnPresentation.js');
  const { translations } = await import('../../translations.js');
  const { LANGUAGES, t, setLanguage } = await import('../../i18n.js');
  const { readFile } = await import('node:fs/promises');
  for (const source of [...Object.values(TURN_LABELS), TURN_LABEL_FALLBACK, ...Object.values(STREAM_ERRORS), STREAM_ERROR_FALLBACK]) {
    for (const { id } of LANGUAGES) assert.ok(translations[source]?.[id]?.trim(), `${source} in ${id}`);
  }
  // Every phase the banner can be in has a label of its own.
  for (const phase of ['submitting', 'waiting', 'thinking', 'replying', 'tools', 'permission', 'checking', 'finishing', 'complete', 'error', 'stopped']) assert.notEqual(turnLabel({ phase }), TURN_LABEL_FALLBACK, phase);
  assert.equal(turnLabel({ phase: 'unheard-of' }), TURN_LABEL_FALLBACK);
  try {
    setLanguage('en');
    assert.equal(t(turnLabel({ phase: 'checking' })), 'Checking the answer');
    assert.equal(t(turnLabel(null, { permission: true })), 'Waiting for your confirmation');
    assert.equal(chatStreamError({ code: 'STREAM_INTERRUPTED' }, t).message, 'The connection dropped before completion was confirmed. Check the conversation first to avoid repeating actions.');
    assert.equal(chatStreamError({}, t).message, 'The request did not finish. Please try again in a moment.');
    // Text the server wrote itself is passed through untouched; the code and ids are kept.
    const error = chatStreamError({ code: 'SOMETHING_ELSE', error: 'Server said so.', turnRequestId: 'q-1', runId: 'r-1' }, t);
    assert.deepEqual([error.message, error.code, error.requestId, error.runId], ['Server said so.', 'SOMETHING_ELSE', 'q-1', 'r-1']);
  } finally { setLanguage('en'); }
  assert.equal(chatStreamError({ code: 'REQUEST_INTERRUPTED' }).message, STREAM_ERRORS.REQUEST_INTERRUPTED, 'without a translator the catalog key is the message');
  // Both call sites translate.
  const composer = await readFile(new URL('./viewComposer.js', import.meta.url), 'utf8');
  assert.match(composer, /const label = t\(turnLabel\(chatState\.activeTurn,/);
  const api = await readFile(new URL('./api.js', import.meta.url), 'utf8');
  assert.equal(api.match(/chatStreamError\([^)]*, t\)/g)?.length, 3);
  assert.doesNotMatch(api, /chatStreamError\((payload|message\.payload|\{ code: 'STREAM_INTERRUPTED' \})\)/);
});

test('portrait holds during streaming, then expires at the saved answer deadline', async () => {
  const { conversationPose, portraitReadingUntil } = await import('./conversationPortrait.js');
  const turn = createTurnPresentation('gesture-test');
  const state = { activeTurn: turn, sending: true, streamingChatId: 'a', portraitPoses: {} };
  for (const event of ['started','reasoning','tool_calls_start','tool_permission','tool_permission_closed']) {
    receiveTurnPresentation(turn, event);
    assert.equal(conversationPose(state, 'a'), 'think', event);
    assert.equal(conversationPose(state, 'b'), '', event);
  }
  state.portraitPoses.a = 'work';
  for (const event of ['delta','checking','done']) {
    receiveTurnPresentation(turn, event);
    assert.equal(conversationPose(state, 'a'), 'work', event);
  }
  const saved = '2026-12-05T10:00:00.000Z';
  const until = portraitReadingUntil({ role: 'assistant', createdAt: saved });
  assert.equal(until, Date.parse(saved) + 30_000);
  assert.equal(portraitReadingUntil({ role: 'user', createdAt: saved }), 0);
  assert.equal(portraitReadingUntil({ role: 'assistant' }), 0);
  assert.equal(conversationPose(state, 'a', until, until + 60_000), 'work');
  state.sending = false;
  assert.equal(conversationPose(state, 'a', until, until - 1), 'work');
  assert.equal(conversationPose(state, 'a', until, until), '');
  assert.equal(conversationPose(state, 'a', until, until + 60_000), '');
  assert.equal(conversationPose(state, 'b', until, until - 1), 'work');
  state.portraitPoses.a = 'input';
  assert.equal(conversationPose(state, 'a', until, until - 1), '');
  delete state.portraitPoses.a;
  state.sending = true;
  assert.equal(conversationPose(state, 'a', until, until - 1), 'think');
});

test('Ultra thinking has a single rigid upward blade aligned in front of the face', async () => {
  const { default: sharp } = await import('sharp');
  const { fileURLToPath } = await import('node:url');
  const image = sharp(fileURLToPath(new URL('../../opening/pose-max-think.webp', import.meta.url)));
  const metadata = await image.metadata();
  assert.equal(metadata.pages ?? 1, 1);
  const { data, info: { width, height, channels } } = await image.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  // Above the head the only opaque silhouette must be the narrow, upright blade.
  // Measure both edges at four heights so a horizontal pose or a bend fails.
  const centers = [];
  for (const fraction of [0.14, 0.20, 0.28, 0.34]) {
    const row = Math.round(height * fraction);
    const solid = Array.from({ length: width }, (_, x) => x)
      .filter(x => data[(row * width + x) * channels + 3] > 120);
    assert.ok(solid.length >= 3 && solid.at(-1) - solid[0] < width * 0.055);
    centers.push((solid[0] + solid.at(-1)) / (2 * width));
  }
  assert.ok(centers.every(x => x > 0.55 && x < 0.61));
  assert.ok(Math.max(...centers) - Math.min(...centers) < 0.015);
});

test('SSE done lets a normal response finish instead of aborting it before EOF', async () => {
  let cancelled = 0, close;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('event: done\ndata: {"messageSaved":true}\n\n'));
      close = setImmediate(() => controller.close());
    },
    cancel() { cancelled++; clearImmediate(close); },
  });
  assert.equal((await stream(body)).messageSaved, true);
  assert.equal(cancelled, 0);
  assert.equal(body.locked, false);
});

test('SSE done remains final when the transport hangs or fails after the receipt', { timeout: 3000 }, async () => {
  for (const hangs of [true, false]) {
    let cancelled = 0;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('event: done\ndata: {"messageSaved":true}\n\n'));
        if (!hangs) setImmediate(() => controller.error(new Error('late failure')));
      },
      cancel() { cancelled++; },
    });
    assert.equal((await stream(body)).messageSaved, true);
    assert.equal(cancelled, hangs ? 1 : 0);
    assert.equal(body.locked, false);
  }
});

test('saved messages require affirmative delivery evidence before notifying or following up',()=>{
  for(const status of [undefined,'blocked','partial','needs_user','completed']){
    const turn=createTurnPresentation('saved');
    receiveTurnPresentation(turn,'done',{messageSaved:true,assistantMessage:{metadata:{completion:{outcome:status}}}});
    assert.equal(turn.phase,status==='completed'?'complete':'error');
  }
});

test('foreign terminal, approval and image events cannot settle or alter a live request', async t => {
  const events = [];
  const frames = [
    ['started',{turnRequestId:'mine',chatId:'chat',runId:'run'}],
    ['delta',{turnRequestId:'other',delta:'wrong answer'}],
    ['image_task_resolved',{chatId:'other',action:'generate'}],
    ['tool_permission',{turnRequestId:'other',requestId:'foreign'}],
    ['tool_permission',{turnRequestId:'mine',requestId:'permission-id'}],
    ['aborted',{turnRequestId:'other'}],
    ['error',{requestId:'other'}],
    ['done',{turnRequestId:'mine',requestId:'other'}],
    ['done',{turnRequestId:'mine',assistantMessage:{metadata:{turnRequestId:'other'}}}],
    ['done',{turnRequestId:'mine',assistantMessage:{metadata:{runId:'wrong'}}}],
    ['done',{turnRequestId:'mine',assistantMessage:{metadata:{chatId:'another'}}}],
    ['done',{turnRequestId:'mine',outcome:'completed'}],
  ];
  t.mock.method(globalThis, 'fetch', async () => new Response(frames.map(([event,data]) =>
    'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n').join('')));
  const result = await streamApi('/test', { body:{requestId:'mine',chatId:'chat'}, onEvent:m=>events.push(m.event) });
  assert.equal(result.outcome,'completed');
  assert.deepEqual(events,['started','tool_permission','done']);
});
