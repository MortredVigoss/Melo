import { drainPostTurnTasks } from '../../runtime/postTurnTasks.js';
import { EMBEDDING_DIMS } from '../../memory/embeddings.js';
import { registerEmbeddingProvider } from '../../memory/embedProviders/createEmbeddingProvider.js';
import { createRequestContext } from '../../runtime/requestContext.js';
import { recoverTaskRuns } from '../task/taskRunLifecycle.js';
import { persistImageProgress, persistResolvedImageTask } from './imageTurnState.js';
import { beginChatRun, completeChatRun, interruptChatRun } from './turnLedger.js';
import { removeTraceFixtureHome } from '../../testSupport/traceFixtureHome.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sendChatMessage } from './sendChatMessage.js';
import { updateStateAtomically, loadState } from '../../state/stateStore.js';
import { registerPlugin, unregisterPlugin } from '../../plugins/hooks.js';

const home = await mkdtemp(join(tmpdir(), 'melo-turn-lifecycle-'));
process.env.MELO_HOME = home;
process.env.MELO_TEST_MODE = '1';
process.env.MELO_MOCK_RESPONSE = 'Hello from the captured configuration.';
// Keep post-turn memory indexing active without starting an unrelated
// native ONNX telemetry worker during the concurrency and recovery tests.
process.env.MELO_EMBED_PROVIDER = 'lifecycle-fixture';
registerEmbeddingProvider('lifecycle-fixture', () => ({
  modelId: 'lifecycle-fixture', dims: EMBEDDING_DIMS,
  async isAvailable() { return true; },
  async embed() {
    const vector = new Float32Array(EMBEDDING_DIMS);
    vector[0] = 1;
    return vector;
  },
}));
const deferred = () => {
  let resolve;
  return { promise: new Promise(r => { resolve = r; }), resolve: (...v) => resolve(...v) };
};
test.after(async () => {
  unregisterPlugin('lifecycle-test');
  await drainPostTurnTasks(home);
  await removeTraceFixtureHome(home);
});

test('concurrent send, bystander append and retry preserve one ordered turn and captured home', async () => {
  await updateStateAtomically(s => {
    s.chats = [{ id: 'one', title: 'One', mode: 'chat', messages: [] }];
  });
  const gate = deferred();
  const entered = deferred();
  const executed = [];
  registerPlugin('lifecycle-test', { 'chat:message:before': async ({ message }) => {
    executed.push(message.content);
    if (message.content === 'hello') { entered.resolve(); await gate.promise; }
  } });
  const first = sendChatMessage({ chatId: 'one', content: 'hello', requestId: 'first', skipBootstrap: true });
  await entered.promise;
  const retry = sendChatMessage({ chatId: 'one', content: 'hello', requestId: 'first', skipBootstrap: true });
  const second = sendChatMessage({ chatId: 'one', content: 'hi', requestId: 'second', skipBootstrap: true });
  await updateStateAtomically(s => {
    s.settings.concurrentEdit = 'kept';
    s.chats[0].messages.push({ id: 'bystander', role: 'user', content: 'a remote observation', createdAt: new Date().toISOString() });
  });
  process.env.MELO_HOME = join(home, 'wrong-home');
  process.env.MELO_MOCK_RESPONSE = 'wrong configuration';
  gate.resolve();
  const [a, b, c] = await Promise.all([first, retry, second]);
  assert.equal(a.assistantMessage.id, b.assistantMessage.id);
  assert.equal(a.runId, b.runId);
  assert.equal(b.replayed, true);
  assert.deepEqual(executed, ['hello', 'hi']);
  const state = await loadState({ home });
  assert.equal(state.settings.concurrentEdit, 'kept');
  assert.equal(state.chats[0].messages.filter(m => m.content === 'hello').length, 1);
  assert.ok(state.chats[0].messages.some(m => m.id === 'bystander'));
  assert.equal(state.chats[0].messages.filter(m => m.role === 'assistant').length, 2);
  assert.match(c.assistantMessage.content, /captured configuration/);
  await assert.rejects(access(join(home, 'wrong-home/desktop/state.json')), { code: 'ENOENT' });
  process.env.MELO_HOME = home;
  process.env.MELO_MOCK_RESPONSE = 'Hello from the captured configuration.';
  await assert.rejects(async () => sendChatMessage({ chatId: 'one', content: 'different', requestId: 'first' }), { code: 'REQUEST_ID_CONFLICT' });
});

test('cancelled request is not automatically replayed; a new request can proceed without duplicate append', async () => {
  const gate = deferred();
  const entered = deferred();
  const abort = new AbortController();
  registerPlugin('lifecycle-test', { 'chat:message:before': async ({ message }) => {
    if (message.content === 'cancel me') { entered.resolve(); await gate.promise; }
  } });
  const first = sendChatMessage({ chatId: 'one', content: 'cancel me', requestId: 'cancelled', signal: abort.signal, skipBootstrap: true });
  await entered.promise;
  const rejection = assert.rejects(first, { name: 'AbortError' });
  abort.abort();
  await rejection;
  const retry = sendChatMessage({ chatId: 'one', content: 'cancel me', requestId: 'cancelled', skipBootstrap: true });
  const retryRejected = assert.rejects(retry, { code: 'REQUEST_INTERRUPTED' });
  gate.resolve();
  await retryRejected;
  await sendChatMessage({ chatId: 'one', content: 'thanks', requestId: 'new-after-cancel', skipBootstrap: true });
  const state = await loadState();
  assert.equal(state.chats[0].messages.filter(m => m.content === 'cancel me').length, 1);
  assert.equal(state.chatRuns.find(r => r.requestId === 'cancelled').status, 'cancelled');
  assert.equal(state.chatRuns.find(r => r.requestId === 'new-after-cancel').status, 'completed');
});

test('a restart, cancellation or failure closes saved image progress in the same durable transition', async () => {
  for (const status of ['interrupted', 'cancelled', 'failed']) {
    const chatId = 'recovery-' + status;
    const abort = new AbortController();
    const context = createRequestContext({ home, requestId: 'image', chatId, signal: abort.signal });
    const input = { chatId, content: 'generate two images' };
    await updateStateAtomically(s => {
      s.chats.push({ id: chatId, title: chatId, mode: 'chat', messages: [
        {id:'question',role:'user',metadata:{runId:context.runId},content:input.content},
      ] });
    }, { home });
    await beginChatRun(input, context);
    const artifacts = [{id:'first',title:'saved',url:'data:image/png;base64,YQ=='}];
    const saved = await persistImageProgress(context, { artifacts, count: 2 });
    const snapshot = async () => {
      const state = await loadState({ home });
      return {
        run: state.chatRuns.find(r => r.runId === context.runId),
        messages: state.chats.find(c => c.id === chatId).messages,
      };
    };
    if (status === 'interrupted') await updateStateAtomically(recoverTaskRuns, {home});
    else {
      if (status === 'cancelled') abort.abort();
      const partial = await interruptChatRun(context, new Error('aborted'));
      assert.equal(partial.id, saved.id);
    }
    const {run,messages} = await snapshot();
    const reply = messages.find(m => m.id === saved.id);
    assert.equal(run.status, status);
    assert.equal(run.assistantMessageId, reply.id);
    assert.equal(reply.metadata.imageDelivery.status, status);
    assert.equal(reply.metadata.completion.outcome, status === 'cancelled' ? 'cancelled' : 'partial');
    assert.deepEqual(reply.metadata.completion.evidenceIds, ['first']);
    await assert.rejects(beginChatRun(input, context), {code:'REQUEST_INTERRUPTED'});
    await assert.rejects(persistImageProgress(context, {artifacts:[],count:2}), {code:'REQUEST_INTERRUPTED'});
    await assert.rejects(persistResolvedImageTask(context, {count: 3}), {code:'REQUEST_INTERRUPTED'});
    await assert.rejects(updateStateAtomically(s => {
      const stale = {id:'wrong',role:'assistant',content:'late'};
      s.chats.find(c => c.id === chatId).messages.push(stale);
      completeChatRun(s, context, stale);
    }, {home}), {code:'REQUEST_INTERRUPTED'});
    await interruptChatRun(context, new Error('late'));
    assert.deepEqual(await snapshot(), {run,messages});
  }
});

test('a completed run cannot replay a bystander message with the same local message id', async () => {
  const chatId = 'receipt';
  const input = { chatId, content: 'hello' };
  const context = createRequestContext({home, chatId, requestId: 'original'});
  await updateStateAtomically(s => {
    s.chats.push({ id: chatId, title: chatId, mode: 'chat', messages: [] });
  }, {home});
  await beginChatRun(input, context);
  await updateStateAtomically(s => {
    const reply = {id:'duplicate',role:'assistant',content:'original'};
    s.chats.find(c => c.id === chatId).messages.push(reply);
    completeChatRun(s, context, reply);
  }, {home});
  for (const changes of [{role:'user'}, {role:'assistant',metadata:{turnRequestId:'foreign'}},
    {role:'assistant',metadata:{runId:'foreign'}}]) {
    await updateStateAtomically(s => {
      Object.assign(s.chats.find(c => c.id === chatId).messages[0], changes);
    }, {home});
    await assert.rejects(beginChatRun(input, context), {code:'REPLY_UNAVAILABLE'});
  }
});
