// Tool-trace replay (design audit D2): a cancelled turn leaves a plain-text
// `[工具轨迹]` assistant message in the chat, and the next turn's model
// request history carries it (so "继续" can pick up where the tools left off).
import { removeTraceFixtureHome } from '../../testSupport/traceFixtureHome.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ORIGINAL_HOME = process.env.MELO_HOME, ORIGINAL_MOCK = process.env.MELO_MOCK_RESPONSE;
const TEST_HOME = mkdtempSync(join(tmpdir(), 'melo-tool-trace-'));
process.env.MELO_HOME = TEST_HOME;
process.env.MELO_TEST_MODE = '1';
mkdirSync(join(TEST_HOME, 'desktop'), { recursive: true });
mkdirSync(join(TEST_HOME, 'workspaces', 'chats', 'trace-chat', 'notes'), { recursive: true });
writeFileSync(join(TEST_HOME, 'workspaces', 'chats', 'trace-chat', 'notes', 'plan.md'), '# Plan\n1. ship D2\n');
writeFileSync(join(TEST_HOME, 'desktop', 'state.json'), JSON.stringify({
  projects: [], tasks: [], approvals: [], artifacts: [], commandRuns: [], externalConnectors: [], externalToolRuns: [],
  chats: [{ id: 'trace-chat', title: 'trace', mode: 'chat', projectId: null, agentId: 'main', messages: [], sessionMemory: [] }],
  agentProfiles: { main: { id: 'main', name: 'main', model: 'gpt-4', identity: '', soulMd: '', tools: ['local-files'], skills: [], channels: {} } },
  projectAgentOverrides: {},
  settings: { selectedProjectId: null, selectedChatId: 'trace-chat', selectedAgentId: 'main', selectedConnectorId: null, selectedFilePath: null, activeMode: 'chat', promptHistory: [], enabledConnectorIds: [], enabledSkillIds: [], customSkills: [] },
}));

const { sendChatMessage } = await import('./sendChatMessage.js');
const { runChatAgentExecutionGraph } = await import('./chatExecutionRunner.js');
const { loadState } = await import('../../state/stateStore.js');
const { buildModelMessagesFromChat } = await import('./messageBuilder.js');
const { readToolInvocationRecords } = await import('../../tools/toolInvocationRecord.js');
const { buildToolTraceText, toolTraceCalls, TOOL_TRACE_PREFIX } = await import('./toolTraceReplay.js');
const { bootstrapBuiltinTools } = await import('../../tools/registry.js');
bootstrapBuiltinTools();

after(async () => {
  await removeTraceFixtureHome(TEST_HOME);
  if (ORIGINAL_HOME === undefined) delete process.env.MELO_HOME; else process.env.MELO_HOME = ORIGINAL_HOME;
  if (ORIGINAL_MOCK === undefined) delete process.env.MELO_MOCK_RESPONSE; else process.env.MELO_MOCK_RESPONSE = ORIGINAL_MOCK;
});

test('buildToolTraceText: oldest first, ≤600 chars, "…等 N 次" when cut, empty when nothing ran', () => {
  assert.equal(buildToolTraceText([]), '');
  const record = (i, status = 'ok') => ({ toolId: 'file_read', argsRedacted: { path: `dir/${'f'.repeat(30)}-${i}.md` }, resultEnvelope: { ok: status === 'ok', status, ...(status === 'error' ? { code: 'NOT_FOUND' } : {}) } });
  const short = buildToolTraceText([record(1), record(2, 'error')], { status: 'cancelled' });
  assert.ok(short.startsWith(`${TOOL_TRACE_PREFIX} 本轮已取消`));
  assert.match(short, /1\. file_read\(path=dir\/f+-1\.md\) ✓/);
  assert.match(short, /2\. file_read\(path=dir\/f+-2\.md\) ✗ NOT_FOUND/);
  const long = buildToolTraceText(Array.from({ length: 40 }, (_, i) => record(i)), { status: 'failed' });
  assert.ok(long.length <= 600, `trace must stay within 600 chars, got ${long.length}`);
  assert.match(long, /…等 \d+ 次$/);
  assert.match(long, /1\. file_read/);
  assert.doesNotMatch(long, /39\. file_read/, 'the newest calls are the ones cut');
});

test('for the user the trace lists what may have changed something, and only counts what was looked up', () => {
  const record = (toolId, argsRedacted, resultEnvelope = { ok: true, status: 'ok' }) => ({ toolId, argsRedacted, resultEnvelope });
  const { actions, more, lookups } = toolTraceCalls([
    record('file_read', { path: 'a.md' }),
    record('file_write', { path: 'b.md', content: 'secret text' }),
    record('file_write', { path: 'c.md' }, { ok: false, status: 'error', code: 'EACCES' }),
    record('file_write', { path: 'd.md' }, { ok: false, status: 'error', code: 'OPERATION_UNCERTAIN' }),
    record('file_write', { path: 'e.md' }, { ok: false, status: 'error', code: 'DENIED', meta: { denied: true } }),
    record('mcp__notes__send', { text: 'hello' }),
  ], [record('bash', { command: 'make' })]);
  assert.deepEqual(actions.map(action => [action.tool, action.subject, action.state]), [
    ['file_write', 'b.md', 'done'], ['file_write', 'c.md', 'failed'], ['file_write', 'd.md', 'unknown'],
    ['mcp__notes__send', 'hello', 'done'], ['bash', 'make', 'unknown']]);
  assert.equal(lookups, 1);
  assert.equal(more, 0);
  const many = toolTraceCalls(Array.from({ length: 25 }, (_, i) => record('file_write', { path: `${i}.md` })));
  assert.deepEqual([many.actions.length, many.more], [20, 5]);
});

test('cancel after one file_read → chat holds a tool-trace line with the file name, and the next turn sends it to the model', async () => {
  process.env.MELO_MOCK_RESPONSE = '<tool_call>{"id":"read-1","name":"file_read","arguments":{"path":"notes/plan.md"}}</tool_call>';
  const abort = new AbortController();
  const events = [];
  // The scheduler rejects the caller as soon as the signal fires while the
  // turn finishes its bookkeeping in the background; the final
  // `execution_scene` (status cancelled) marks that bookkeeping done.
  let settled; const settledPromise = new Promise(resolve => { settled = resolve; });
  const turn = sendChatMessage({ chatId: 'trace-chat', content: '看一下计划', requestId: 'trace-turn-1', signal: abort.signal, skipBootstrap: true,
    sseEmitter: (event, payload) => {
      events.push({ event, payload });
      if (event === 'tool_calls_done') abort.abort();
      if (event === 'execution_scene' && payload?.scene?.status === 'cancelled') settled();
    } });
  await assert.rejects(turn, error => error?.name === 'AbortError' || error?.code === 'ABORT_ERR');
  await settledPromise;
  const done = events.find(e => e.event === 'tool_calls_done');
  assert.equal(done.payload.results[0].ok, true, 'the file was actually read before the cancel');
  const start = events.find(e => e.event === 'tool_calls_start');
  assert.equal(start.payload.calls[0].arguments.path, 'notes/plan.md');

  const state = await loadState({ home: TEST_HOME });
  const chat = state.chats.find(c => c.id === 'trace-chat');
  assert.equal(state.chatRuns.find(r => r.requestId === 'trace-turn-1').status, 'cancelled');
  const trace = chat.messages.find(m => m.kind === 'tool-trace');
  assert.ok(trace, 'a tool-trace assistant message is persisted on cancel');
  assert.equal(trace.role, 'assistant');
  assert.ok(trace.content.startsWith(TOOL_TRACE_PREFIX));
  assert.match(trace.content, /file_read\(path=notes\/plan\.md\) ✓/);
  assert.ok(trace.content.length <= 600);
  assert.equal(trace.metadata.toolTrace.status, 'cancelled');
  assert.equal(trace.metadata.runId, done.payload.runId);
  const records = await readToolInvocationRecords(trace.metadata.runId, { home: TEST_HOME });
  assert.equal(records.length, 1);
  assert.equal(records[0].toolId, 'file_read');

  // The replay survives hydration and enters the history window…
  const history = buildModelMessagesFromChat(chat, { windowTokens: 60_000 });
  assert.ok(history.some(m => m.role === 'assistant' && String(m.content).includes('notes/plan.md')), 'history window carries the trace');

  // …and the next turn's model request actually contains it.
  chat.messages.push({ id: 'trace-user-2', role: 'user', content: '继续', createdAt: new Date().toISOString() });
  let requestMessages = null;
  const result = await runChatAgentExecutionGraph({ config: { authMode: 'unset', apiKey: '', baseUrl: '', model: 'gpt-4' }, state, chat,
    workspace: { rootPath: join(TEST_HOME, 'workspaces', 'chats', 'trace-chat'), exists: true, entries: [], filePaths: [], fileCount: 0, selectedFilePath: null, selectedFile: null, commandTemplates: [], commandRuns: [] },
    connectors: [], skills: [], latestUserMessage: '继续', agentId: 'main',
    _dependencies: { getEmbedding: async () => null, createReply: async options => {
      requestMessages = options.messages;
      return '好的，接着上次读过的计划继续。';
    } } });
  assert.equal(result.normalizedReply.content, '好的，接着上次读过的计划继续。');
  assert.deepEqual(result.normalizedReply.completion.evidenceIds, []);
  assert.equal(result.normalizedReply.completion.completedSteps, 0, 'a restored trace is not a newly executed step');
  const serialized = JSON.stringify(requestMessages);
  assert.ok(serialized.includes(TOOL_TRACE_PREFIX) && serialized.includes('notes/plan.md'), 'next turn prompt history includes the tool trace with the file name');
  assert.ok(!JSON.stringify(history).includes('read-1'), 'the legacy trace remains plain text with no call IDs');
  assert.ok(serialized.includes(`${trace.metadata.runId}/tool/0%3Aread-1/result`), 'canonical history links to the saved UI event');
  function assertNoReplay(value) {
    if (!value || typeof value !== 'object') return;
    assert.ok(!['function_call', 'function_call_output', 'tool_use', 'tool_result'].includes(value.type), 'history must not reconstruct executable protocol objects');
    assert.ok(!Object.hasOwn(value, 'call_id') && !Object.hasOwn(value, 'tool_call_id') && !Object.hasOwn(value, 'tool_calls'));
    for (const child of Object.values(value)) assertNoReplay(child);
  }
  assertNoReplay(requestMessages);
});

test('a trace tells finished, possibly finished and never started calls apart, and keeps the last two when it is cut', () => {
  const call = (path, envelope) => ({ toolId: 'file_write', argsRedacted: { path }, ...(envelope ? { resultEnvelope: envelope } : {}) });
  const ok = { status: 'ok' }, stopped = { status: 'error', code: 'ABORTED', meta: { executionStarted: false } }, denied = { status: 'error', code: 'PERMISSION_DENIED', meta: { denied: true } };
  const lines = buildToolTraceText([call('a', ok), call('b', stopped), call('c', denied)], { status: 'interrupted', unfinished: [call('d')] }).split('\n');
  assert.match(lines[0], /本轮已中断，之前已执行 1 次/);
  assert.equal(lines[1], '1. file_write(path=a) ✓');
  assert.match(lines[2], /^可能已执行 1 次/);
  assert.equal(lines[3], '1. file_write(path=d)');
  assert.equal(lines[4], '没有执行 2 次：');
  assert.equal(lines[5], '1. file_write(path=b) ✗ ABORTED；2. file_write(path=c) ✗ PERMISSION_DENIED');
  assert.doesNotMatch(buildToolTraceText([call('b', stopped)], { status: 'cancelled' }), /已执行/);

  const many = Array.from({ length: 30 }, (_, index) => call(`${'long/'.repeat(8)}${index}`, ok));
  const cut = buildToolTraceText(many, { status: 'interrupted', unfinished: [call('last')] });
  assert.ok(cut.length <= 600);
  assert.match(cut, /…等 \d+ 次\n可能已执行 1 次[^\n]*\n1\. file_write\(path=last\)$/);
});

test('recovery writes what a killed run left behind, once, next to a reply that was already saved', async () => {
  const { appendToolInvocationRecord, buildToolInvocationRecord, noteToolInvocationStart } = await import('../../tools/toolInvocationRecord.js');
  const { recoverInterruptedRuns } = await import('../task/taskRunLifecycle.js');
  const call = id => ({ id, name: 'bash', arguments: { command: `work ${id}`, api_key: 'hidden-value' } });
  const note = (runId, id) => noteToolInvocationStart({ runId, iteration: 0, call: call(id) }, { home: TEST_HOME });
  note('killed', 'one');
  appendToolInvocationRecord(buildToolInvocationRecord({ runId: 'killed', iteration: 0, call: call('one'), result: { ok: true, output: 'done' } }), { home: TEST_HOME });
  note('killed', 'two');
  assert.equal((await readToolInvocationRecords('killed', { home: TEST_HOME })).length, 1, 'a note is not a record');
  note('pictures', 'three');
  const run = (chatId, runId, more) => ({ chatId, runId, requestId: runId, status: 'running', ...more });
  const state = { agentProfiles: {}, chats: ['killed', 'pictures', 'quiet'].map(id => ({ id, messages: [{ id: `${id}-question`, role: 'user', content: 'x' }] })),
    chatRuns: [run('killed', 'killed'), run('pictures', 'pictures', { assistantMessageId: 'saved' }), run('quiet', 'quiet'), { ...run('quiet', 'over'), status: 'completed' }] };
  state.chats[1].messages.push({ id: 'saved', role: 'assistant', content: 'One picture.', metadata: { runId: 'pictures', turnRequestId: 'pictures', chatId: 'pictures', imageDelivery: { status: 'running', count: 2 } } });
  await recoverInterruptedRuns(state, { home: TEST_HOME });
  const after = structuredClone(state);
  await recoverInterruptedRuns(state, { home: TEST_HOME });
  assert.deepEqual(state, after);
  assert.deepEqual(state.chatRuns.map(row => row.status), ['interrupted', 'interrupted', 'interrupted', 'completed']);
  const [killed, pictures, quiet] = state.chats.map(chat => chat.messages.slice(1));
  assert.equal(killed.length, 1);
  assert.deepEqual([killed[0].kind, killed[0].metadata.runId, killed[0].metadata.toolTrace.status], ['tool-trace', 'killed', 'interrupted']);
  assert.match(killed[0].content, /已执行 1 次[^\n]*\n1\. bash\(command=work one[^\n]* ✓\n可能已执行 1 次[^\n]*\n1\. bash\(command=work two/);
  assert.doesNotMatch(JSON.stringify(killed), /hidden-value/);
  assert.equal(pictures.length, 1);
  assert.match(pictures[0].content, /^One picture\.[^]*可能已执行 1 次[^]*work three/);
  assert.deepEqual(quiet, []);
});
