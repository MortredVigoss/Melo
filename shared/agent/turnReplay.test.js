import test from 'node:test';
import assert from 'node:assert/strict';
import { startTurn, advanceTurn } from './turn.js';
import { evaluateJSON } from './index.js';
import { workRecord, resumedWork } from './askUser.js';
import { completionReceipt, completionSummary } from './completion.js';
import { createCoreTurn } from '../../src/runtime/sharedAgentCore.js';

// 2026-11-10 agent audit, second pass.

// After a completion check sends an answer back, or once work was assigned, the reducer refuses a call
// that already succeeded in the turn: a write, and equally a call whose effect is unknown. An earlier
// version of this round let a command run again "once something else had succeeded since". The pre-push
// review showed what that lets through: a turn that replays its steps in order passes at every step,
// including a command that appends to a file. Only a call the tool itself declares read-only repeats.
function turn(tools = ['run_command', 'file_write', 'mcp:mail:send', 'file_read']) {
  let state = startTurn({ runId: 'r', turnId: 't', allowedTools: tools, now: 0, hostToolSchemas: true }), tick = 0;
  const step = (type, fields = {}) => { state = advanceTurn(state, { type, runId: 'r', turnId: 't', ...fields }, ++tick); return state; };
  const run = (calls, ok = true) => { step('request'); step('calls', { calls }); const permitted = [...state.permitted], rejections = { ...state.rejections }; for (const call of calls) step('result', { callId: call.id, ok }); return { permitted, rejections }; };
  const correct = () => { step('request'); step('feedback', { repair: true }); };
  return { step, run, correct, get state() { return state; } };
}
const command = (id, text = 'npm test') => ({ id, name: 'run_command', arguments: { command: text }, effect: 'unknown' });
const write = (id, content = 'one') => ({ id, name: 'file_write', arguments: { path: 'a.txt', content }, effect: 'write' });

test('after a correction a command with an unknown effect is not replayed, whatever succeeded since', () => {
  const t = turn();
  const append = id => command(id, 'echo done >> build.log');
  t.run([append('first')]); t.run([write('w1')]); t.run([command('tests')]);
  t.correct();
  assert.equal(t.run([append('again-at-once')]).rejections['again-at-once'], 'ALREADY_EXECUTED');
  assert.deepEqual(t.run([write('fix', 'two')]).permitted, ['fix'], 'new work is still possible');
  // The same plan again, step by step. Each step ran before and something else has succeeded since.
  assert.equal(t.run([append('replay-1')]).rejections['replay-1'], 'ALREADY_EXECUTED', 'an append is not safe to repeat because another step succeeded in between');
  assert.equal(t.run([write('replay-2')]).rejections['replay-2'], 'ALREADY_EXECUTED');
  assert.equal(t.run([command('replay-3')]).rejections['replay-3'], 'ALREADY_EXECUTED', 'the reducer cannot tell a test run from an append, so both stay refused');
  assert.deepEqual([t.state.repeatable, t.state.lastEffect], [undefined, undefined], 'no state that could let a replay through is kept');
  // The ledger only applies once a correction or an assignment began: before that the model repeats what it likes.
  const free = turn();
  free.run([append('a')]);
  assert.deepEqual(free.run([append('b')]).permitted, ['b']);
});

test('a completed write, an extension tool and a member\'s command are never repeated', () => {
  const t = turn();
  const mail = id => ({ id, name: 'mcp:mail:send', arguments: { to: 'a@fixture.invalid' }, effect: 'unknown' });
  t.run([write('w1')]); t.run([mail('m1')]); t.run([command('c1')]);
  t.correct();
  t.run([write('other', 'two')]);
  const replay = t.run([write('w2'), mail('m2')]);
  assert.equal(replay.rejections.w2, 'ALREADY_EXECUTED');
  assert.equal(replay.rejections.m2, 'ALREADY_EXECUTED', 'an extension tool\'s effect cannot be told');
  // A command a member ran is not the lead's own to repeat, whatever happened since.
  const lead = turn();
  lead.step('request'); lead.step('feedback', { internalRouting: true, successfulEffects: ['member-ran-tests'] });
  lead.run([write('lead-write')]);
  assert.equal(lead.run([{ ...command('lead-run'), fingerprint: 'member-ran-tests' }]).rejections['lead-run'], 'ALREADY_EXECUTED');
  // The lead's own command becomes a member's once a member reports the same fingerprint.
  const both = turn();
  both.run([{ ...command('own'), fingerprint: 'shared-run' }]);
  both.step('request'); both.step('feedback', { internalRouting: true, successfulEffects: ['shared-run'] });
  both.run([write('change')]);
  assert.equal(both.run([{ ...command('own-again'), fingerprint: 'shared-run' }]).rejections['own-again'], 'ALREADY_EXECUTED');
});

test('a read is never recorded as an effect, and the desktop bridge asks the tool what a call does', () => {
  const listing = { id: 'run_command', effectFor: args => /^(ls|git status)\b/u.test(args?.command || '') ? 'read' : 'unknown' };
  const core = createCoreTurn({ goal: 'fix the build', tools: [listing, { id: 'file_write' }], allowedTools: ['run_command', 'file_write'] });
  const run = calls => { core.update('request'); core.update('calls', { calls }); const permitted = calls.filter(call => core.permits(call.id)).map(call => call.id); core.results(calls.map(call => ({ call, result: { ok: true, output: 'ok' } }))); return permitted; };
  const call = (id, text) => ({ id, name: 'run_command', arguments: { command: text } });
  run([call('ls-1', 'ls src'), call('test-1', 'npm test')]);
  core.update('request'); core.update('feedback', { repair: true });
  assert.deepEqual(run([call('ls-2', 'ls src'), call('test-2', 'npm test')]), ['ls-2'], 'a call the tool declares read-only repeats; a command whose effect is unknown does not');
  const refusal = core.rejectionResult('test-2');
  assert.equal(refusal.error, 'ALREADY_EXECUTED');
  assert.equal(refusal.output, 'Tool request rejected by the shared loop policy: ALREADY_EXECUTED. This exact operation already succeeded earlier in this task and was not run again. Use its earlier result.', 'the model is told what happened, and is not told that it may simply try again');
  assert.deepEqual(run([{ id: 'edit', name: 'file_write', arguments: { path: 'a.js', content: 'fixed' } }]), ['edit']);
  assert.deepEqual(run([call('test-3', 'npm test'), call('ls-3', 'ls src')]), ['ls-3'], 'another effect succeeding in between changes nothing');
});

test('the last answer that was written is what a turn that ends early delivers', () => {
  const core = createCoreTurn({ goal: '读取目录并总结', tools: [{ id: 'file_read' }], allowedTools: ['file_read'] });
  assert.equal(core.pendingCandidate, '');
  core.update('request');
  assert.equal(core.candidate('目录里有三个文件。\n[UNCERTAIN: 子目录]'), false);
  assert.deepEqual([core.repairPending, core.pendingCandidate], [true, '目录里有三个文件。\n[UNCERTAIN: 子目录]'], 'still written while the Agent goes on');
  core.amend('只看顶层');
  assert.equal(core.pendingCandidate, '', 'it answered an older request');
});

test('half a surrogate pair never leaves the core', () => {
  // The answer limit cuts between the two halves of the emoji; the half used to be written as an escape
  // that the iPhone's JSON parser rejects, and the whole operation's result was lost.
  const reply = 'a'.repeat(23999) + '🌧 rain';
  const state = JSON.parse(evaluateJSON(JSON.stringify({ version: 1, op: 'goal', action: 'start', goal: '明天的天气', id: 'g' }))).value;
  const out = evaluateJSON(JSON.stringify({ version: 1, op: 'goal', action: 'candidate', state, candidate: { reply, tools: ['web_search'] }, observations: [] }));
  assert.doesNotMatch(out, /\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f][0-9a-f]{2})/iu, 'no unpaired high half');
  assert.doesNotMatch(out, /(?<!\\ud[89ab][0-9a-f]{2})\\ud[c-f][0-9a-f]{2}/iu, 'no unpaired low half');
  const value = JSON.parse(out).value;
  assert.equal(value.candidate.length, 24000);
  assert.equal(value.candidate.endsWith('�'), true, 'the half is replaced, the rest is kept');
  // A whole emoji is untouched.
  const whole = JSON.parse(evaluateJSON(JSON.stringify({ version: 1, op: 'goal', action: 'candidate', state, candidate: { reply: '🌧 rain', tools: ['web_search'] }, observations: [] }))).value;
  assert.equal(whole.candidate, '🌧 rain');
});

test('a direct interrupted write stays uncertain across call ids, while a timed-out read can retry', () => {
  const t = turn();
  const read = id => ({id, name:'file_read', arguments:{path:'a.txt'},effect:'read'});
  t.step('request');
  const batch = t.step('calls',{calls:[write('first'),write('duplicate'),read('observation')]});
  assert.deepEqual(batch.permitted,['first','observation']);
  t.step('result',{callId:'first',ok:false,code:'TIMEOUT'});
  t.step('result',{callId:'duplicate',ok:false,code:'ALREADY_ATTEMPTED'});
  t.step('result',{callId:'observation',ok:false,code:'TIMEOUT'});
  assert.equal(t.state.uncertainEffects.length,1);
  t.step('request');
  const next=t.step('calls',{calls:[write('retry'),read('inspect'),write('different','new')]});
  assert.equal(next.rejections.retry,'ALREADY_ATTEMPTED');
  assert.deepEqual(next.permitted,['inspect','different']);
});

test('a timeout before dispatch does not mark a write as attempted', () => {
  const t = turn();
  t.step('request');
  t.step('calls', { calls: [write('not-started')] });
  t.step('result', { callId: 'not-started', ok: false, code: 'TIMEOUT', executionStarted: false });
  t.step('request');
  assert.deepEqual(t.step('calls', { calls: [write('retry')] }).permitted, ['retry']);
});

test('resuming a question keeps the history and replay fence, never a receipt for a new effect', () => {
  const scope = 'same-owner', goal = 'Deliver the new output.', answer = 'Ready.\n[DONE: delivered the requested result]';
  const build = () => createCoreTurn({ goal, allowedTools: ['file_write'], tools: [{ id: 'file_write', effect: 'write' }] });
  const record = workRecord({ scope, messageId: 'question', effects: { successful: ['already'], uncertain: ['pending'] },
    observations: [
      { type: 'tool', name: 'send', id: 'm', ok: true, executed: true, output: 'sent earlier', effect: 'write' },
      { type: 'tool', name: 'file_write', id: 'w', ok: true, executed: true, binding: { target: 'plan.txt' }, effect: 'write' },
    ] });
  for (const perform of [false, true]) {
    const core = build();
    const resumed = resumedWork(record, { scope, questionId: 'question' });
    core.resume(resumed);
    assert.match(resumed.instructions, /sent earlier/);
    assert.deepEqual(core.effects, { successful: ['already'], uncertain: ['pending'] });
    core.update('request');
    if (perform) {
      const call = write('this-turn');
      core.update('calls', { calls: [call] });
      core.results([{ call, result: { ok: true, output: 'written', meta: { path: 'a.txt', executionStarted: true } } }]);
      core.update('request');
    }
    core.candidate(answer, { reviewer: true });
    assert.equal(core.repairPending, !perform);
    if (core.repairPending) {
      core.update('feedback', { repair: true }); core.update('request');
      core.candidate(answer, { reviewer: true });
    }
    core.update('complete');
    const receipt = core.receipt(goal, answer);
    assert.equal(receipt.outcome, perform ? 'completed' : 'partial');
    assert.equal(receipt.reason, perform ? 'ACTIONS_RECORDED' : 'REQUESTED_ACTION_NOT_PERFORMED');
    assert.equal(receipt.completedSteps, perform ? 1 : 0);
    assert.deepEqual(receipt.evidenceIds, perform ? ['this-turn'] : []);
  }
});

test('a mixed question fences all calls, including members and overflow beyond the admission window', () => {
  for (const order of ['before', 'after', 'beyond']) {
    const t = turn();
    const batch = [write('w1'), command('c1')];
    if (order === 'beyond') for (let i = 0; i < 33; i++) batch.push(write('later' + i));
    batch[order === 'before' ? 'unshift' : 'push']({ id:'ask', name:'ask_user', arguments:{} });
    const result = t.run(batch, false);
    assert.deepEqual(result.permitted, []);
    assert.ok(batch.every(call => result.rejections[call.id] === 'QUESTION_MIXED'));
  }
});
