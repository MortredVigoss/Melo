import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm, access, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {executeTool} from '../testSupport/directAgentFixture.js';
import { bashTool } from './builtins/bashTool.js';
import { resolveFileSafety } from '../safety/fileSafetyGate.js';

test('timeout aborts the actual tool signal and suppresses late output/results', async () => {
  let signal;
  const output = [];
  const observations = [];
  const tool = { id: 'cancel-test', requiresPermission: false, timeout: 20,
    async run(args, context) {
      signal = context.signal;
      await delay(60);
      context.onOutput('late output');
      context.sseEmitter('late', {});
      return { ok: true, output: 'late success' };
    } };
  const result = await executeTool(tool, {}, { onOutput: chunk => output.push(chunk), sseEmitter: (event, payload) => {
    if (event === 'execution_event') observations.push(payload);
    else output.push(event);
  } });
  assert.equal(result.ok, false);
  assert.equal(result.meta.timedOut, true);
  assert.equal(signal.aborted, true);
  await delay(80);
  assert.deepEqual(output, []);
  assert.deepEqual(observations.map(event => event.status), ['queued', 'running', 'failed']);
  assert.equal(observations.at(-1).errorCode, 'TOOL_TIMEOUT');
});

test('parent cancellation aborts a running cooperative tool, not just the caller', async () => {
  const controller = new AbortController();
  let finished = false;
  const result = await executeTool({ id: 'parent-cancel', requiresPermission: false,
    async run(args, { signal }) {
      controller.abort();
      await delay(50, null, { signal });
      finished = true;
    } }, {}, { signal: controller.signal });
  assert.equal(result.meta.aborted, true);
  assert.equal(finished, false);
});

test('bash cancellation kills the child process group before a delayed file write', async t => {
  const root = await mkdtemp(join(tmpdir(), 'melo-bash-cancel-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const controller = new AbortController();
  const result = await executeTool(bashTool, { command: 'printf STARTED; sleep 0.4; printf late > late.txt' }, {
    workspacePath: root, signal: controller.signal,
    sseEmitter: (event, payload) => {
      if (event === 'tool_permission') resolveFileSafety(payload.requestId, 'once');
    },
    onOutput: () => controller.abort(),
  });
  assert.equal(result.meta.aborted, true);
  await delay(600);
  await assert.rejects(access(join(root, 'late.txt')), { code: 'ENOENT' });
});

test('executor deadline stops a real command even when its own timeout is longer', async t => {
  const root = await mkdtemp(join(tmpdir(), 'melo-bash-timeout-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const result = await executeTool({ ...bashTool, timeout: 80 }, {
    command: 'sleep 0.4; printf late > late.txt', timeout: 30000,
  }, { workspacePath: root, sseEmitter: (event, payload) => resolveFileSafety(payload.requestId, 'once') });
  assert.equal(result.meta.timedOut, true);
  await delay(600);
  await assert.rejects(access(join(root, 'late.txt')), { code: 'ENOENT' });
});

test('a search whose settings allow more than the general tool limit is given that time', async t => {
  // 2026-11-10 agent audit, second pass: the search timeout can be raised to 120 s on the settings page,
  // and the executor ended every tool at 60 s.
  const { toolTimeoutCeiling } = await import('./executor.js');
  const { webSearchTool } = await import('./builtins/webSearchTool.js');
  const { fetchUrlTool } = await import('./builtins/fetchUrlTool.js');
  assert.equal(toolTimeoutCeiling(webSearchTool, {}), 60000, 'the default settings fit the general limit');
  assert.equal(toolTimeoutCeiling(fetchUrlTool, {}), 60000);
  assert.equal(toolTimeoutCeiling(webSearchTool, { agentRuntime: { search: { timeoutMs: 120000 } } }), 120000 + 14000 + 5000, 'the saved search timeout and the result read');
  assert.equal(toolTimeoutCeiling(fetchUrlTool, { operationalLimits: { search: { fetchTimeoutMs: 90000 } } }), 90000 + 20000 + 5000);
  assert.equal(toolTimeoutCeiling({ id: 'plain' }, {}), 60000);
  assert.equal(toolTimeoutCeiling({ id: 'quick', timeout: 20 }, {}), 20, 'a tool\'s own shorter ceiling is kept');
  assert.equal(toolTimeoutCeiling({ id: 'never-less', timeoutFor: () => 5 }, {}), 60000);
  // Through the executor, on a mocked clock: still running at 60 s, ended at its own ceiling.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let aborted = false, begin;
  const begun = new Promise(resolve => { begin = resolve; });
  const slow = { id: 'slow-search', requiresPermission: false, timeoutFor: config => (config.agentRuntime?.search?.timeoutMs || 0) + 5000,
    run: (args, { signal }) => new Promise((resolve, reject) => { begin(); signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }, { once: true }); }) };
  const pending = executeTool(slow, {}, { config: { agentRuntime: { search: { timeoutMs: 100000 } } } });
  await begun;
  t.mock.timers.tick(60000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(aborted, false, 'the general limit no longer ends it');
  t.mock.timers.tick(45000);
  const result = await pending;
  assert.equal(aborted, true);
  assert.equal(result.meta.timedOut, true);
  assert.match(JSON.stringify(result), /timed out after 105s/);
});

test('a timed-out direct write cannot start again under a new tool call id', async t => {
  const {createRequestContext} = await import('../runtime/requestContext.js');
  const {createTurnEffects} = await import('../runtime/turnEffects.js');
  const home = await mkdtemp(join(tmpdir(), 'melo-direct-write-'));
  t.after(() => rm(home, {recursive:true, force:true}));
  const requestContext = Object.freeze({...createRequestContext({home,chatId:'direct'}),
    turnBinding:{role:'main',taskId:null,project:null}, turnEffects:createTurnEffects()});
  const pending = Promise.withResolvers();
  let calls = 0, finished = 0;
  const tool = {id:'fixture_write', effect:'write', requiresPermission:false, timeout:25,
    async run() { calls++; await pending.promise; finished++; return {ok:true,output:'ok'}; }};
  const invoke = toolCallId => executeTool(tool,{value:'same'},{requestContext,toolCallId,chatId:'direct',workspacePath:home});
  try {
    assert.equal((await invoke('first')).error,'TIMEOUT');
    assert.equal((await invoke('next')).error,'TURN_EFFECT_ALREADY_ATTEMPTED');
    assert.equal(calls,1);
  } finally { pending.resolve(); await new Promise(resolve=>setImmediate(resolve)); }
  assert.equal(finished,1);
  assert.equal((await invoke('after-settle')).error,'TURN_EFFECT_ALREADY_ATTEMPTED');
  assert.equal(calls,1);
});

test('a stop while a card is open counts the call as not run; an allowed call is noted before it changes anything', async t => {
  const { fileWriteTool } = await import('./builtins/fileWriteTool.js');
  const { fileReadTool } = await import('./builtins/fileReadTool.js');
  const [root, other] = await Promise.all(['melo-card-', 'melo-outside-'].map(async name => realpath(await mkdtemp(join(tmpdir(), name)))));
  t.after(() => Promise.all([root, other].map(path => rm(path, { recursive: true, force: true }))));
  await writeFile(join(other, 'page.txt'), 'outside');
  const target = join(root, 'new.txt');
  const asks = [[fileWriteTool, { path: target, content: 'x' }], [bashTool, { command: `echo x > ${target}` }], [fileReadTool, { path: join(other, 'page.txt') }],
    [{ id: 'asks_before', requiresPermission: true, run: async () => ({ ok: true, output: '' }) }, {}]];
  const attempt = async ([tool, args], onCard) => {
    const notes = [], controller = new AbortController();
    const result = await executeTool(tool, args, { workspacePath: root, chatId: 'cards', providerCallId: 'call', signal: controller.signal,
      onExecutionStarted: id => notes.push([id, existsSync(target)]),
      sseEmitter: (event, payload) => { if (event === 'tool_permission') onCard(payload, controller); } });
    return { result, notes };
  };
  for (const ask of asks) {
    const { result, notes } = await attempt(ask, (card, controller) => queueMicrotask(() => controller.abort()));
    assert.deepEqual([ask[0].id, result.meta.aborted, result.meta.executionStarted, notes], [ask[0].id, true, false, []]);
  }
  assert.equal(existsSync(target), false);
  for (const ask of asks.slice(0, 2)) {
    const { result, notes } = await attempt(ask, card => resolveFileSafety(card.requestId, 'once'));
    assert.deepEqual([result.ok, notes, existsSync(target)], [true, [['call', false]], true], ask[0].id);
    await rm(target);
  }
  const read = await attempt(asks[2], card => resolveFileSafety(card.requestId, 'once'));
  assert.deepEqual([read.result.ok, read.notes], [true, []], 'a read leaves nothing to note');
});
