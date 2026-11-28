import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdtemp, realpath, rm, readdir, writeFile, mkdir, utimes, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import { bashTool, formatCommandOutput, MAX_TIMEOUT_MS } from './bashTool.js';
import { commandOutputTool } from './commandOutputTool.js';
import { commandLogDir } from '../commandLog.js';
import { toolTimeoutCeiling } from '../executor.js';

// Coding plan 2026-11-28, P0-2: commands may run for minutes, their output reaches the model as its
// beginning and end, and the full output can be read back. Real processes in a throwaway workspace
// and a throwaway Melo home.

async function freshGate() {
  const grants = await import('../../safety/chatScopedGrants.js');
  grants.clearChat();
  const gate = await import('../../safety/fileSafetyGate.js');
  gate._clearPendingForTests();
  return gate;
}
const approve = gate => (event, payload) => { if (event === 'tool_permission') queueMicrotask(() => gate.resolveFileSafety(payload.requestId, 'once')); };

async function withPlace(fn) {
  const ws = await realpath(await mkdtemp(join(tmpdir(), 'melo-bash-ws-')));
  const home = await realpath(await mkdtemp(join(tmpdir(), 'melo-bash-home-')));
  try { await fn({ ws, home }); }
  finally { await rm(ws, { recursive: true, force: true }); await rm(home, { recursive: true, force: true }); }
}
const run = async (args, { ws, home, chatId = 'chat-coding', signal } = {}) => {
  const gate = await freshGate();
  return bashTool.run(args, { workspacePath: ws, meloHome: home, chatId, sseEmitter: approve(gate), signal });
};
const exists = path => access(path).then(() => true, () => false);

test('a command may run for up to ten minutes; the executor limit for the tool sits above that', () => {
  assert.equal(MAX_TIMEOUT_MS, 600_000);
  assert.ok(toolTimeoutCeiling(bashTool) > MAX_TIMEOUT_MS, 'the command timer stops it first and keeps its output');
  assert.match(bashTool.parametersSchema.properties.timeout.description, /default: 120000, max: 600000/);
});

test('a small output keeps its earlier form; a failure names its exit code', async () => {
  await withPlace(async place => {
    const small = await run({ command: 'echo hi' }, place);
    assert.equal(small.ok, true);
    assert.equal(small.output, 'stdout:\nhi');
    const failed = await run({ command: 'echo out; exit 3' }, place);
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'EXIT_NONZERO');
    assert.equal(failed.meta.exitCode, 3);
    assert.match(failed.output, /^stdout:\nout\n\nexit code: 3$/);
    assert.equal((await readdir(place.home)).length, 0, 'an output that fits writes no log');
  });
});

test('a timeout stops the whole process group, keeps the output so far and says it timed out', async () => {
  await withPlace(async place => {
    const marker = join(place.ws, 'after-sleep');
    const result = await run({ command: `echo started; sleep 3; touch ${marker}`, timeout: 1000 }, place);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'TIMEOUT');
    assert.equal(result.meta.timedOut, true);
    assert.equal(result.meta.aborted, false, 'a timeout is not a cancellation');
    assert.match(result.output, /started/);
    assert.match(result.output, /Timed out after 1 s; the command was stopped/);
    await new Promise(resolve => setTimeout(resolve, 3500));
    assert.equal(await exists(marker), false, 'the rest of the command never ran');
  });
});

test('the user can stop one command: its output so far is kept and the model is told who stopped it', async () => {
  await withPlace(async place => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(Object.assign(new Error('stop'), { code: 'STOPPED_BY_USER' })), 400);
    const result = await run({ command: 'echo first; sleep 5; echo never' }, { ...place, signal: controller.signal });
    assert.equal(result.code, 'STOPPED_BY_USER');
    assert.equal(result.meta.stoppedByUser, true);
    assert.equal(result.meta.aborted, true);
    assert.match(result.output, /first/);
    assert.doesNotMatch(result.output, /never/);
    assert.match(result.output, /The user stopped this command after \d+ s/);
  });
});

test('a long output reaches the model as its beginning and end, and the whole output can be read back', async () => {
  await withPlace(async place => {
    const result = await run({ command: 'ls /melo-no-such-directory; seq 1 20000' }, place);
    assert.equal(result.ok, true);
    assert.ok(result.output.length <= 7_900, `fits the model window (${result.output.length})`);
    assert.match(result.output, /^stdout:\n1\n2\n/, 'the beginning');
    assert.match(result.output, /\n19999\n20000\n\nstderr:\n/, 'the end of stdout');
    assert.match(result.output, /No such file or directory/, 'a short stderr is shown whole');
    assert.match(result.output, /characters not shown/);
    const id = result.meta.outputLog?.id;
    assert.ok(id, 'the full output was saved');
    assert.match(result.output, new RegExp(`command_output tool, id "${id}"`));
    assert.match(result.output, /stdout 20,000 lines/);

    const context = { meloHome: place.home, chatId: 'chat-coding' };
    const tail = await commandOutputTool.run({ id, tail_lines: 2 }, context);
    assert.equal(tail.ok, true);
    assert.match(tail.output, /\t19999\n\d+\t20000\n\[lines \d+–\d+ of \d+; end of output\]$/);
    const middle = await commandOutputTool.run({ id, start_line: 10001, end_line: 10002 }, context);
    assert.match(middle.output, /^10001\t\d+\n10002\t\d+\n\[lines 10001–10002 of \d+; the next window starts at start_line 10003\]$/);
    const first = await commandOutputTool.run({ id }, context);
    assert.ok(first.output.length <= 8_000);
    assert.equal((await commandOutputTool.run({ id }, { ...context, chatId: 'another-chat' })).error, 'NOT_FOUND', 'another conversation reads nothing');
    assert.equal((await commandOutputTool.run({ id: '../../etc/passwd' }, context)).error, 'NOT_FOUND');
  });
});

test('characters split between two reads stay whole', async () => {
  await withPlace(async place => {
    const result = await run({ command: 'yes 中文测试输出 | head -n 4000' }, place);
    assert.equal(result.ok, true);
    assert.doesNotMatch(result.output, /�/u);
    assert.match(result.output, /中文测试输出\n\[… [\d,]+ characters not shown …\]\n/u);
  });
});

test('a conversation keeps its newest 40 logs for 7 days', async () => {
  await withPlace(async place => {
    const dir = commandLogDir(place.home, 'chat-coding');
    await mkdir(dir, { recursive: true });
    const old = Date.now() / 1000 - 60;
    for (let index = 0; index < 45; index++) {
      const file = join(dir, `old${String(index).padStart(3, '0')}-${'a'.repeat(12)}.log`);
      await writeFile(file, 'old');
      await utimes(file, old + index, old + index);
    }
    const expired = join(dir, `expired-${'b'.repeat(12)}.log`);
    await writeFile(expired, 'expired');
    await utimes(expired, Date.now() / 1000 - 8 * 24 * 3600, Date.now() / 1000 - 8 * 24 * 3600);
    const result = await run({ command: 'seq 1 5000' }, place);
    const logs = (await readdir(dir)).filter(name => name.endsWith('.log'));
    assert.equal(logs.length, 40);
    assert.ok(logs.includes(`${result.meta.outputLog.id}.log`), 'the new log is kept');
    assert.ok(!logs.includes(`expired-${'b'.repeat(12)}.log`));
    assert.ok(!logs.includes(`old000-${'a'.repeat(12)}.log`), 'the oldest go first');
  });
});

test('the room is shared between the streams: a short one is shown whole, a long one is shortened', () => {
  const snap = text => ({ head: text, tail: '', total: text.length, lines: text.split('\n').length, omitted: 0 });
  const long = Array.from({ length: 5000 }, (_, index) => `line ${index + 1}`).join('\n');
  const output = formatCommandOutput({ streams: [['stdout', snap(long)], ['stderr', snap('one warning')]], ok: false, exitCode: 2, log: { id: 'abc123-0123456789ab', capped: false } });
  assert.ok(output.length <= 7_900);
  assert.match(output, /stderr:\none warning/);
  assert.match(output, /^stdout:\nline 1\n/);
  assert.match(output, /line 5000\n\nstderr/);
  assert.match(output, /exit code: 2/);
  assert.equal(formatCommandOutput({ streams: [['stdout', snap('')], ['stderr', snap('')]], ok: true, exitCode: 0 }), '(no output)');
  assert.equal(formatCommandOutput({ streams: [['stdout', snap('')], ['stderr', snap('')]], ok: false, exitCode: 4 }), 'exited with code 4');
});
