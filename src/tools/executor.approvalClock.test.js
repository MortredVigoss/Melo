// The time a card is open is not the time of the tool that asked: its limit stands still
// until the card is closed, and goes on from there. Every clock and timer here is mocked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeTool } from '../testSupport/directAgentFixture.js';
import { createRequestContext } from '../runtime/requestContext.js';
import { runWithRequestContext } from '../runtime/requestScope.js';
import { createRunBudget } from '../runtime/runBudget.js';
import { runClock } from '../runtime/userWait.js';
import { requestWrite, resolveFileSafety } from '../safety/fileSafetyGate.js';
import { toolTimeoutCeiling } from './executor.js';
import { resolvePermission } from './permissions.js';
import { fileDeleteTool } from './builtins/fileDeleteTool.js';
import { fileEditTool } from './builtins/fileEditTool.js';
import { fileMkdirTool } from './builtins/fileMkdirTool.js';
import { fileMoveTool } from './builtins/fileMoveTool.js';
import { fileRestoreTool } from './builtins/fileRestoreTool.js';
import { fileWriteTool } from './builtins/fileWriteTool.js';
import { scheduledTaskTool } from './builtins/scheduledTaskTool.js';
import { provideScheduledTasks } from '../services/task/scheduledTasks.js';

const SECOND = 1000, LIMIT = 60;

async function setup(t, { deadline = 600, kept = false } = {}) {
  const [home, root] = await Promise.all(['melo-clock-home-', 'melo-clock-work-'].map(async name => realpath(await mkdtemp(join(tmpdir(), name)))));
  t.after(() => Promise.all([home, root].map(path => rm(path, { recursive: true, force: true }))));
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const budget = createRunBudget({ now: runClock(() => Date.now()), overrides: { deadlineMs: deadline * SECOND } });
  const requestContext = Object.freeze({ ...createRequestContext({ home, chatId: 'clock', budget }), ...(kept ? { waitsForUser: { waiting() {}, answered() {} } } : {}) });
  const cards = [], closed = [], waiting = [];
  const sseEmitter = (event, payload) => {
    if (event === 'tool_permission') { cards.push(payload); waiting.splice(0).forEach(look => look()); }
    if (event === 'tool_permission_closed') closed.push(payload.reason);
  };
  return {
    home, root, cards, closed,
    // The gate answers a file card at once, permissions.js the general card of a tool with a promise.
    answer: ({ requestId, kind }, scope, extras) => runWithRequestContext(requestContext, () => kind === 'file_safety'
      ? resolveFileSafety(requestId, scope, extras) : resolvePermission(requestId, scope !== 'deny', scope)),
    options: { workspacePath: root, chatId: 'clock', requestContext, sseEmitter },
    /** The card with this number, as soon as it is open. */
    card: async number => { while (cards.length < number) await new Promise(look => waiting.push(look)); return cards[number - 1]; },
    // Half a second at a time: one long tick would run every timer at its end.
    pass: async seconds => { for (let left = seconds * 2; left > 0; left--) { t.mock.timers.tick(SECOND / 2); await settled(); } },
  };
}
const settled = async () => { for (let i = 0; i < 3; i++) await new Promise(done => setImmediate(done)); };

/** A tool that works for as long as it may, after the cards `ask` opens. */
function worker(ask, { id = 'clock_probe', before = Promise.resolve() } = {}) {
  const started = Promise.withResolvers(), resumed = Promise.withResolvers();
  // How long the disk takes is real time, which no mocked clock shows: wait for `started` and `resumed`, not for a number of turns.
  const seen = { asked: [], working: 0, stopped: 0, started: started.promise, resumed: resumed.promise };
  const tool = { id, requiresPermission: false, run: async (_, context) => {
    started.resolve();
    await before;
    seen.asked = await Promise.all(ask(context).map(question => question.then(() => 'yes', error => error.message)));
    seen.working++;
    resumed.resolve();
    await new Promise((_, reject) => context.signal.addEventListener('abort', () => { seen.stopped++; reject(context.signal.reason); }, { once: true }));
  } };
  return { tool, seen };
}
const write = (context, path) => requestWrite({ path, chatId: context.chatId, sseEmitter: context.sseEmitter, signal: context.signal, workspacePath: context.workspacePath, isCreate: true });

test('every tool that asks on a card of its own does its work when the user takes longer than the limit of the tool to allow it', async t => {
  const { home, root, cards, options, card, answer, pass } = await setup(t, { deadline: 3600 });
  const at = name => join(root, name);
  const allowLate = async (tool, args, asks = 1) => {
    assert.equal(toolTimeoutCeiling(tool, {}), LIMIT * SECOND, `${tool.id} has the general limit`);
    const first = cards.length, pending = executeTool(tool, args, options);
    for (let number = first + 1; number <= first + asks; number++) {
      const asked = await card(number);
      await pass(LIMIT + 30);
      assert.deepEqual(await answer(asked, 'once', { confirmInput: asked.expectedConfirmation }), { ok: true }, tool.id);
    }
    const result = await pending;
    assert.equal(result.ok, true, `${tool.id}: ${result.output}`);
    return result;
  };
  await allowLate(fileMkdirTool, { path: at('notes') });
  assert.equal((await stat(at('notes'))).isDirectory(), true);
  await allowLate(fileWriteTool, { path: at('notes/a.txt'), content: 'one' });
  assert.equal(await readFile(at('notes/a.txt'), 'utf8'), 'one');
  await allowLate(fileEditTool, { path: at('notes/a.txt'), old_string: 'one', new_string: 'two' });
  assert.equal(await readFile(at('notes/a.txt'), 'utf8'), 'two');
  await allowLate(fileMoveTool, { src: at('notes/a.txt'), dst: at('notes/b.txt') }, 2); // The general card of the tool, then the one with both paths.
  assert.equal(await readFile(at('notes/b.txt'), 'utf8'), 'two');
  const { meta } = await allowLate(fileDeleteTool, { paths: [at('notes/b.txt')] }, 2);
  await assert.rejects(stat(at('notes/b.txt')), { code: 'ENOENT' });
  await allowLate(fileRestoreTool, { action: 'restore', operationId: meta.operationId });
  assert.equal(await readFile(at('notes/b.txt'), 'utf8'), 'two');
  const saved = [];
  provideScheduledTasks(home, { add: async task => { saved.push(task.title); return { ...task, id: 'task', nextRunAt: Date.now() }; } });
  t.after(() => provideScheduledTasks(home, null));
  await allowLate(scheduledTaskTool, { action: 'create', title: 'Digest', instructions: 'Write the digest.', repeat: 'interval', everyMinutes: 60 });
  assert.deepEqual(saved, ['Digest']);
});

test('a late refusal and a card nobody answers end as refused, not as timed out, and write nothing', async t => {
  const { root, closed, options, card, answer, pass } = await setup(t);
  const path = join(root, 'new.txt');
  const refused = executeTool(fileWriteTool, { path, content: 'x' }, options);
  const asked = await card(1);
  await pass(LIMIT + 30);
  assert.equal(answer(asked, 'deny').ok, true);
  assert.equal((await refused).error, 'PERMISSION_DENIED');
  const unanswered = executeTool(fileWriteTool, { path: join(root, 'other.txt'), content: 'x' }, options);
  await card(2);
  await pass(120);
  const result = await unanswered;
  assert.deepEqual([result.error, closed], ['PERMISSION_DENIED', ['timeout']]);
  assert.match(result.output, /timed out after 120s/);
  for (const name of ['new.txt', 'other.txt']) await assert.rejects(stat(join(root, name)), { code: 'ENOENT' });
});

for (const { name, kept, asks = ['a.txt'], close } of [
  { name: 'allowed', close: async ({ card, answer, pass }) => { await pass(90); answer(await card(1), 'once'); return [/^yes$/]; } },
  { name: 'allowed after an hour in a run that is kept for the user', kept: true, close: async ({ card, answer, pass }) => { await pass(3600); answer(await card(1), 'once'); return [/^yes$/]; } },
  { name: 'refused', close: async ({ card, answer, pass }) => { await pass(90); answer(await card(1), 'deny'); return [/denied/]; } },
  { name: 'expired', close: async ({ pass }) => { await pass(120); return [/timed out after 120s/]; } },
  { name: 'withdrawn, because the same question was refused', asks: ['a.txt', 'a.txt'], close: async ({ card, answer, pass, closed }) => {
    await card(2); await pass(90);
    answer(await card(1), 'deny');
    assert.deepEqual(closed, ['refused']);
    return [/denied/, /already refused/];
  } },
]) test(`the limit of the tool goes on from where it stood once its card is ${name}`, async t => {
  const run = await setup(t, { kept });
  const { promise: before, resolve: ask } = Promise.withResolvers();
  const { tool, seen } = worker(context => asks.map(path => write(context, join(run.root, path))), { before });
  const pending = executeTool(tool, {}, run.options);
  await seen.started;
  await run.pass(40); // 20 seconds are left.
  ask();
  await run.card(1);
  const answers = await close(run);
  await seen.resumed;
  assert.equal(seen.asked.length, answers.length);
  // Questions asked side by side open their cards in any order.
  for (const expected of answers) assert.ok(seen.asked.some(answer => expected.test(answer)), `${expected} in ${JSON.stringify(seen.asked)}`);
  await run.pass(19);
  assert.deepEqual([seen.working, seen.stopped], [1, 0], 'the wait used none of the time');
  await run.pass(2);
  assert.equal(seen.stopped, 1, 'working uses up what was left, not a new limit');
  const result = await pending;
  assert.deepEqual([result.code, result.meta.timedOut], ['TIMEOUT', true]);
});

test('with several cards open the limit goes on when the last one closes, whatever the tool says meanwhile', async t => {
  const { root, card, answer, options, pass } = await setup(t);
  let say;
  const { tool, seen } = worker(context => { say = context.onExecutionState; return ['a.txt', 'b.txt'].map(path => write(context, join(root, path))); });
  const pending = executeTool(tool, {}, options);
  const [first, second] = [await card(1), await card(2)];
  await pass(30);
  answer(first, 'once');
  // One of two parallel page reads goes on (networkAccess.js) while the other still asks.
  say('waiting'); say('running');
  await pass(80);
  assert.equal(seen.stopped, 0, 'the second card is still open');
  assert.equal(answer(second, 'once').ok, true);
  await seen.resumed;
  await pass(LIMIT - 1);
  assert.deepEqual([seen.asked, seen.stopped], [['yes', 'yes'], 0]);
  await pass(2);
  assert.equal((await pending).code, 'TIMEOUT');
  assert.equal(seen.stopped, 1);
});

test('a card of a member stops the limit of the tool the member works in as well', async t => {
  const { root, card, answer, options, pass } = await setup(t);
  let inner;
  const { tool, seen } = worker(context => [
    executeTool(fileWriteTool, { path: join(root, 'member.txt'), content: 'member' }, { ...options, requestContext: context.requestContext, signal: context.signal }).then(result => { inner = result; })], { id: 'outer_probe' });
  const pending = executeTool(tool, {}, options);
  const asked = await card(1);
  await pass(LIMIT + 30);
  answer(asked, 'once');
  while (!inner) await settled();
  assert.deepEqual([inner.ok, await readFile(join(root, 'member.txt'), 'utf8'), seen.stopped], [true, 'member', 0]);
  await pass(LIMIT + 1);
  assert.equal((await pending).code, 'TIMEOUT');
});

test('the time limit of the run still ends a tool whose card is open', async t => {
  const { root, card, answer, closed, options, pass } = await setup(t, { deadline: 75 });
  const pending = executeTool(fileWriteTool, { path: join(root, 'late.txt'), content: 'x' }, options);
  const asked = await card(1);
  await pass(80);
  const result = await pending;
  assert.deepEqual([result.code, result.meta.executionStarted, closed], ['BUDGET_EXHAUSTED', false, ['cancelled']]);
  assert.equal(answer(asked, 'once').ok, false, 'nothing is left to answer');
  await assert.rejects(stat(join(root, 'late.txt')), { code: 'ENOENT' });
});
