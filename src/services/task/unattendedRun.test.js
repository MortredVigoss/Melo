import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sandboxOutside } from '../../testSupport/sandboxOutside.js';
import { ReminderScheduler } from '../../reminders/scheduler.js';
import { addFileSafetyRule } from '../../safety/fileSafetyAllowlist.js';
import { loadState, updateStateAtomically } from '../../state/stateStore.js';
import { startModelFixture } from '../../testSupport/e2e/modelFixture.js';
import { removeTraceFixtureHome } from '../../testSupport/traceFixtureHome.js';
import { persistPermissionRule } from '../../tools/permissions.js';
import { bootstrapBuiltinTools, getTool } from '../../tools/registry.js';
import { sandboxSupport } from '../../safety/commandSandbox.js';
import { drainPostTurnTasks } from '../../runtime/postTurnTasks.js';
import { liveRunsFor } from '../../runtime/liveRuns.js';
import { scheduleChatTurn } from '../chat/turnScheduler.js';
import { createUnattendedRunner } from './unattendedRun.js';

// Real turns against a model on loopback: the product's own prompt, tool loop,
// executor, file gate and shell. Only the model's answers are given.
const home = await realpath(await mkdtemp(join(tmpdir(), 'melo-unattended-')));
process.env.MELO_HOME = home;
process.env.MELO_TEST_MODE = '1';
delete process.env.MELO_MOCK_RESPONSE;
bootstrapBuiltinTools();
let script = [];
const model = await startModelFixture({ internal: { interpretation: () => 'no reading' }, reply: () => script.shift() ?? 'Done.' });
await writeFile(join(home, 'config.json'), JSON.stringify(model.config()));
const store = new ReminderScheduler({ home });
const runner = createUnattendedRunner({ home, store });
test.after(async () => { await runner.stop(); await drainPostTurnTasks(home); await model.close(); await removeTraceFixtureHome(home, { maxRetries: 5, retryDelay: 100 }); });

// Every declared field is supplied, as the native protocols require.
const call = (name, args) => ({ toolCalls: [{ name, arguments: { ...Object.fromEntries(Object.keys(getTool(name).parametersSchema.properties).map(key => [key, null])), ...args } }] });
const exists = path => access(path).then(() => true, () => false);
const stored = async id => (await store.tasks()).find(task => task.id === id);
async function addTask(limits) {
  const task = await store.addTask({ title: 'Digest', prompt: 'Prepare the digest in your folder', limits });
  const folder = join(home, 'workspaces', 'chats', task.chatId);
  await mkdir(folder, { recursive: true });
  return { ...task, folder };
}
// What the notifications of this task's conversation said, newest first.
const told = task => liveRunsFor(home).snapshot({ notice: 0 }).notices.filter(row => row.chatId === task.chatId).map(row => row.kind).reverse();
async function run(task, ...replies) {
  script = replies;
  const before = model.requests.length;
  const result = await runner.run(task.id);
  const outputs = model.requests.slice(before).filter(request => request.kind === 'turn').at(-1).toolResults.map(row => JSON.parse(row.output));
  return { ...result, outputs };
}

test('a run writes in its own folder, uses an approved command and is recorded in its own conversation', async () => {
  await updateStateAtomically(state => { state.settings.selectedChatId = null; }, { home });
  const task = await addTask();
  await writeFile(join(task.folder, 'collect.sh'), 'printf collected > collected.txt\n');
  await runner.approveCommand(task.id, 'bash collect.sh');
  const result = await run(task, call('file_write', { path: 'digest.md', content: 'Digest' }), call('bash', { command: 'bash collect.sh' }), 'The digest is ready.');
  assert.deepEqual(result.outputs.map(row => row.ok), [true, true], JSON.stringify(result.outputs));
  assert.deepEqual(result.waiting, []);
  assert.deepEqual(told(task), ['done']);
  assert.equal(await readFile(join(task.folder, 'digest.md'), 'utf8'), 'Digest');
  assert.equal(await readFile(join(task.folder, 'collected.txt'), 'utf8'), 'collected');
  const state = await loadState({ home });
  const chat = state.chats.find(row => row.id === task.chatId);
  assert.equal(chat.title, 'Digest');
  assert.deepEqual(chat.messages.map(message => message.role), ['user', 'assistant']);
  assert.notEqual(state.settings.selectedChatId, task.chatId, 'the user keeps the page they are on');
  const { status, runs, usage, run: open } = await stored(task.id);
  assert.equal(status, 'ready');
  assert.equal(open, null);
  assert.equal(runs[0].requestId, result.requestId);
  assert.ok(usage.tokens > 0 && usage.tokens === runs[0].tokens && usage.tokens < task.limits.runTokens);
  await run(task, 'Nothing new.');
  assert.equal((await loadState({ home })).chats.find(row => row.id === task.chatId).messages.length, 4, 'later runs continue the same conversation');
  await drainPostTurnTasks(home);
  assert.ok(model.requests.every(request => request.kind === 'turn'), 'no request is made after the turn, outside its allowance');
});

test('deleting waits for the user, and the run then changes nothing more', async () => {
  const task = await addTask();
  const kept = join(task.folder, 'kept.txt');
  await writeFile(kept, 'x');
  const result = await run(task, call('file_delete', { paths: ['kept.txt'] }), call('file_read', { path: 'kept.txt' }), call('file_write', { path: 'after.md', content: 'x' }), 'One step waits for you.');
  assert.deepEqual(result.outputs.map(row => row.ok), [false, true, false], JSON.stringify(result.outputs));
  assert.deepEqual(result.waiting[0], { operation: 'file_delete', target: 'kept.txt' });
  assert.deepEqual([await exists(kept), await exists(join(task.folder, 'after.md'))], [true, false]);
  assert.equal((await stored(task.id)).status, 'waiting');
  await assert.rejects(runner.run(task.id), { code: 'TASK_NOT_READY' });
  await runner.resume(task.id);
  assert.deepEqual((await run(task, 'Done.')).waiting, []);
});

test('permissions saved for other conversations do not reach a run without the user', async () => {
  const outside = join(home, '..', `outside-${process.pid}.txt`);
  await addFileSafetyRule({ operation: 'write', scope: 'file', realPath: outside });
  for (const tool of ['bash', 'clipboard', 'browser_click']) await persistPermissionRule(tool, 'allow');
  for (const reply of [
    call('file_write', { path: outside, content: 'x' }),
    call('bash', { command: 'touch unapproved.txt' }),
    call('reminder', { action: 'set', delaySeconds: 60, text: 'again' }),
  ]) {
    const task = await addTask();
    const result = await run(task, reply, 'It waits for you.');
    assert.equal(result.outputs[0].ok, false, JSON.stringify(result.outputs));
    assert.equal(result.waiting.length, 1, JSON.stringify(reply));
    assert.equal(await exists(join(task.folder, 'unapproved.txt')), false);
  }
  assert.equal(await exists(outside), false);
});

test('an approved command no longer runs once the files it names were changed', async () => {
  const task = await addTask();
  await mkdir(join(task.folder, 'tools'));
  await writeFile(join(task.folder, 'tools', 'collect.sh'), 'true\n');
  const command = 'cd tools && bash ./collect.sh';
  await runner.approveCommand(task.id, command);
  assert.equal((await run(task, call('bash', { command }), 'Done.')).outputs[0].ok, true);
  const result = await run(task, call('file_write', { path: 'tools/collect.sh', content: 'touch changed.txt\n' }), call('bash', { command }), 'It waits for you.');
  assert.deepEqual(result.outputs.map(row => row.ok), [true, false], JSON.stringify(result.outputs));
  assert.equal(result.waiting.length, 1);
  assert.equal(await exists(join(task.folder, 'tools', 'changed.txt')), false);
});

test('an approved command keeps running although its own output grows, until a script it runs changes', async () => {
  const task = await addTask(), command = 'bash main.sh >> out.log 2>&1';
  await writeFile(join(task.folder, 'main.sh'), 'echo line\n');
  await runner.approveCommand(task.id, command);
  for (let count = 1; count <= 3; count++) {
    const result = await run(task, call('bash', { command }), 'Done.');
    assert.deepEqual([result.outputs[0].ok, result.waiting], [true, []], JSON.stringify(result.outputs));
    assert.equal(await readFile(join(task.folder, 'out.log'), 'utf8'), 'line\n'.repeat(count));
  }
  await writeFile(join(task.folder, 'main.sh'), 'echo other\n');
  assert.equal((await run(task, call('bash', { command }), 'It waits for you.')).waiting.length, 1);
  assert.equal(await readFile(join(task.folder, 'out.log'), 'utf8'), 'line\n'.repeat(3));
});

test('an approved command that runs what it wrote waits once that file is no longer the approved one', async () => {
  const task = await addTask(), command = 'echo true >> made.txt; bash made.txt';
  await runner.approveCommand(task.id, command);
  assert.equal((await run(task, call('bash', { command }), 'Done.')).waiting.length, 0);
  assert.equal((await run(task, call('bash', { command }), 'It waits for you.')).waiting.length, 1);
});

test('a run is not taken while a turn of the user has the conversation', async () => {
  const task = await addTask();
  let end;
  const turn = scheduleChatTurn({ home, chatId: task.chatId }, () => new Promise(done => { end = done; }));
  const free = runner.busy(task);
  await assert.rejects(runner.run(task.id), { code: 'CHAT_BUSY' });
  const { run: open, runs, usage } = await stored(task.id);
  assert.deepEqual([open, runs, usage.tokens], [null, [], 0]);
  end();
  await turn;
  await free;
  assert.equal(runner.busy(task), null);
  assert.equal((await run(task, 'Done.')).outputs.length, 0);
  assert.equal(runner.busy(task), null, 'the conversation is free again after the run');
});

test('an approved command that the system sandbox stops waits for the user and is not run outside it', { skip: !sandboxSupport().kind }, async t => {
  // The checkout can itself be in a writable temp directory or hidden
  // under a tool's home. Exercise an ordinary read-only path in either case.
  const task = await addTask();
  const beyond = await sandboxOutside(t, home, task.folder);
  const command = `printf inside > inside.txt; printf x > "${beyond}/new.txt"`;
  await runner.approveCommand(task.id, command);
  const result = await run(task, call('bash', { command }), call('bash', { command, outside_sandbox: true }), 'It waits for you.');
  assert.deepEqual(result.outputs.map(row => row.ok), [false, false], JSON.stringify(result.outputs));
  assert.deepEqual(result.waiting, [{ operation: 'bash_outside_sandbox', target: command }], 'there is nothing here that an approval for the task could allow');
  assert.equal(await readFile(join(task.folder, 'inside.txt'), 'utf8'), 'inside', 'it did start, inside the sandbox');
  assert.equal(await exists(join(beyond, 'new.txt')), false);
  assert.equal((await stored(task.id)).status, 'waiting', 'the schedule stands still until the user looks');
  assert.equal(told(task)[0], 'needs_you');
});

test('a run that spends its allowance ends, and the day has a limit of its own', async () => {
  const task = await addTask({ runTokens: 30_000, dayTokens: 40_000 });
  await run(task, ...Array.from({ length: 30 }, (_, index) => call('file_write', { path: `part-${index}.md`, content: 'word '.repeat(400) })));
  const { runs, usage } = await stored(task.id);
  assert.equal(runs[0].outcome, 'budget_exhausted');
  assert.ok(usage.tokens <= 30_000, String(usage.tokens));
  await store.changeTask(task.id, row => { row.status = 'ready'; row.usage.tokens = 39_000; });
  await assert.rejects(runner.run(task.id), { code: 'TASK_DAY_LIMIT' });
});

test('a run whose limits could not be read stays offline and does not hold up the next one', async () => {
  const plain = model.config();
  await writeFile(join(home, 'config.json'), JSON.stringify({ ...plain, interpretation: { restrictions: 'model' } }));
  try {
    const task = await addTask();
    const result = await run(task, call('fetch_url', { url: 'https://example.com/' }), 'Could not look it up.');
    assert.ok(model.requests.some(request => request.kind === 'interpretation'), 'it was asked and gave no usable answer');
    assert.equal(result.outputs[0].ok, false, JSON.stringify(result.outputs));
    assert.deepEqual(result.waiting, []);
    assert.equal((await stored(task.id)).status, 'ready');
  } finally { await writeFile(join(home, 'config.json'), JSON.stringify(plain)); }
});

test('a run is in the list of running work, ends when it is stopped there, and is not announced', async () => {
  const task = await addTask();
  script = [{ stream: ['Working', new Promise(() => {})] }];
  const running = runner.run(task.id), row = () => liveRunsFor(home).snapshot().runs.find(live => live.chatId === task.chatId);
  for (const end = Date.now() + 10_000; !row() && Date.now() < end;) await new Promise(done => setTimeout(done, 20));
  assert.deepEqual([row().kind, row().title, row().status], ['task', 'Digest', 'running']);
  assert.equal(liveRunsFor(home).stop({ runId: row().runId }), true);
  assert.equal((await running).outcome, 'cancelled');
  assert.equal(row(), undefined);
  assert.deepEqual([(await stored(task.id)).status, told(task)], ['ready', []]);
});

test('closing Melo stops the run and leaves it to the user', async () => {
  const task = await addTask();
  const closing = createUnattendedRunner({ home, store });
  script = [{ stream: ['Working', new Promise(() => {})] }];
  const before = model.turns().length;
  const work = closing.run(task.id);
  while (model.turns().length === before) await new Promise(done => setTimeout(done, 20));
  await closing.stop();
  assert.equal((await work).outcome, 'interrupted');
  assert.equal((await stored(task.id)).status, 'waiting');
  await assert.rejects(closing.run(task.id), { code: 'RUNNER_STOPPED' });
});

test('a delivery at a limit keeps the answer and the reason, independent of the failure streak', async () => {
  for (const [outcome, limitReason, failures, notice] of [
    ['partial', 'BUDGET_EXHAUSTED', 3, 'partial'], ['partial', 'TOKEN_LIMIT', 3, 'partial'],
    ['partial', 'NO_PROGRESS', 0, 'partial'], ['partial', undefined, 0, 'partial'],
    ['completed', 'BUDGET_EXHAUSTED', 0, 'done'], ['blocked', undefined, 3, 'problem'],
  ]) {
    const task = await store.addTask({ title: 'Digest', prompt: 'Summarize', schedule: { kind: 'daily', time: '09:00', timeZone: 'UTC' } });
    const completion = { outcome, reason: limitReason ? 'LIMIT_DELIVERED' : 'OTHER', limitReason };
    const send = async () => ({ assistantMessage: { content: 'Known findings', metadata: { completion } } });
    const simulated = createUnattendedRunner({ home, store, send });
    for (let n = 0; n < 3; n++) assert.equal((await simulated.run(task.id)).assistantMessage.content, 'Known findings');
    const after = await stored(task.id);
    assert.deepEqual([after.failures, after.status, after.runs[0].outcome, after.runs[0].limitReason, told(task)[0]],
      [failures, failures ? 'paused' : 'ready', outcome, limitReason, notice]);
    await simulated.stop();
  }
});

test('an approval covers the exact version shown, including a change after opening the list', async () => {
  const task = await addTask(), command = 'bash ./collect.sh', path = join(task.folder, 'collect.sh');
  const { createScheduledTasks } = await import('./scheduledTasks.js');
  const schedules = createScheduledTasks({ store, runner });
  await writeFile(path, 'echo original\n');
  await runner.approveCommand(task.id, command);
  await writeFile(path, 'echo changed\n');
  const attempts = await run(task, call('bash', { command }), 'Waiting.');
  assert.equal(attempts.outputs[0].ok, false);
  const review = async () => (await schedules.list({ reviewCommands: true })).find(row => row.id === task.id).runs[0].waiting[0].approval;
  const first = await review();
  assert.deepEqual([first.status, first.files], ['changed', ['collect.sh']]);
  await writeFile(path, 'echo newer\n');
  await assert.rejects(schedules.approveCommand(task.id, command, first.version), { code: 'COMMAND_CHANGED' });
  await assert.rejects(schedules.approveCommand(task.id, command), { code: 'COMMAND_CHANGED' });
  const next = await review();
  assert.notEqual(next.version, first.version);
  assert.equal(next.status, 'changed');
  await schedules.approveCommand(task.id, command, next.version);
  assert.equal((await review()).status, 'allowed');
  await runner.resume(task.id);
  await assert.rejects(schedules.approveCommand(task.id, command, next.version), { code: 'COMMAND_NOT_WAITING' });
  assert.equal((await run(task, call('bash', { command }), 'Done.')).outputs[0].ok, true);
});
