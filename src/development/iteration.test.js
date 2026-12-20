import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { candidateFileOperation } from './candidateFiles.js';
import { assessComparisons, beginAttempt, iterationPlan, trialPlan, withIterationBudget } from './iteration.js';
import { recordUsage } from '../runtime/runBudget.js';
import { candidateTools } from './agent.js';

test('development files support nested discovery, stable pagination, guarded block edits and permissions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'melo-dev-files-')); t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src/a'), 'hello\nworld\n', { mode: 0o755 }); await writeFile(join(root, 'src/b'), '');
  await symlink(tmpdir(), join(root, 'external'));
  const read = args => candidateFileOperation(root, 'read', args);
  assert.deepEqual((await read({ path: '.' })).entries, ['src/']);
  assert.deepEqual(await read({ path: 'src', limit: 1 }), { path: 'src', entries: ['a'], total: 2, nextOffset: 1 });
  assert.deepEqual((await read({ path: 'src', offset: 1 })).entries, ['b']);
  const page = await read({ path: 'src/a', limit: 5 });
  assert.equal(page.content, 'hello'); assert.equal(page.nextOffset, 5);
  const edit = { path: 'src/a', expectedHash: page.hash, before: 'world', after: 'Melo' };
  await candidateFileOperation(root, 'edit', edit);
  assert.equal(await readFile(join(root, 'src/a'), 'utf8'), 'hello\nMelo\n'); assert.equal((await stat(join(root, 'src/a'))).mode & 0o111, 0o111);
  await assert.rejects(candidateFileOperation(root, 'edit', edit), /changed/);
  await assert.rejects(read({ path: 'external' }), /Symbolic/);
  await assert.rejects(read({ path: '../outside' }), /candidate/);
});

test('disabled and review-only simulators never dispatch a native action', () => {
  let invoked = 0;
  assert.ok(!candidateTools({}, null).some(t => t.id === 'candidate_simulator'));
  assert.ok(!candidateTools({}, null, { readOnly: true, simulate() { invoked++; } }).some(t => t.id === 'candidate_simulator'));
  assert.equal(invoked, 0);
});

test('campaign reserves model usage before execution; restart and comparison share the original allocation', async () => {
  const iteration = iterationPlan({ nextGoal: 'Independent goal', acceptance: 'process.exit(0)' });
  const job = { id: 'parent', iteration }, first = beginAttempt(iteration);
  const saved = [];
  await withIterationBudget(job, async j => saved.push(j.iteration.charged), 'implement', async budget => {
    assert.equal(saved[0], 70000);
    recordUsage(budget, { inputTokens: 500, outputTokens: 20, toolCalls: 2 });
  });
  assert.equal(iteration.charged, 520); assert.equal(first.implement.tokens, 520);
  const control = trialPlan(job, 'control', 'old'), candidate = trialPlan(job, 'candidate', 'new');
  assert.equal(control.tokenLimit, candidate.tokenLimit); assert.equal(control.timeLimitMs, candidate.timeLimitMs);
  assert.equal(iteration.tokenLimit + control.tokenLimit + candidate.tokenLimit, 200000);
  iteration.charged = iteration.tokenLimit;
  let calls = 0;
  await assert.rejects(withIterationBudget(job, async () => {}, 'review', () => { calls++; }), /Insufficient/);
  assert.equal(calls, 0);
});

test('the external assessor requires accepted pairs and repeated measurements', () => {
  const pair = { control: { accepted: true, tokens: 100 }, candidate: { accepted: true, tokens: 70 } };
  assert.equal(assessComparisons([pair], 'tokens').decision, 'insufficient-repetitions');
  assert.equal(assessComparisons([pair, pair, pair], 'tokens').decision, 'measured-improvement');
  assert.equal(assessComparisons([{ ...pair, candidate: { ...pair.candidate, accepted: false } }, pair, pair], 'tokens').decision, 'regression');
  assert.throws(() => iterationPlan({ nextGoal: 'x', acceptance: 'x', repetitions: 3, totalTokens: 100000 }), /Allocate/);
});

test('an explicit simulator screenshot uses the model image channel while the text receipt stays compact', async () => {
  let reads = 0;
  const tool = candidateTools({}, null, { simulate: async () => ({ hash: 'screen' }), imageForModel: async hash => {
    assert.equal(hash, 'screen'); reads++; return 'data:image/jpeg;base64,QUJD';
  } }).find(t => t.id === 'candidate_simulator');
  const screenshot = await tool.run({ action: 'screenshot' });
  assert.equal(reads, 1); assert.match(screenshot.meta.modelImage, /^data:image/); assert.ok(!screenshot.output.includes('base64'));
  await tool.run({ action: 'status' }); assert.equal(reads, 1);
});

test('classifies repairs apart from regression, invalid evidence, and unverified engineering status', () => {
  const compare = (a, b) => assessComparisons([{control:{accepted:a},candidate:{accepted:b}}], 'tokens');
  assert.equal(compare(false,true).decision,'repair-observed');
  assert.equal(compare(true,false).decision,'regression');
  assert.equal(compare(false,false).decision,'acceptance-incomplete');
  assert.equal(compare(undefined,true).decision,'inconclusive');
  const paused = {control:{accepted:false,status:'interrupted'},candidate:{accepted:true}};
  assert.equal(assessComparisons([paused],'elapsedMs').invalid,1);
  assert.equal(iterationPlan({nextGoal:'test', acceptance:'true',repetitions:3,totalTokens:540000}).repetitions,3);
});
test('a ratio of separate medians cannot hide two slower tasks; repetitions cannot promote a tool', () => {
  const pair = (a,b) => ({control:{accepted:true,tokens:a},candidate:{accepted:true,tokens:b}});
  const result = assessComparisons([pair(1,2),pair(100,120),pair(110,10)],'tokens');
  assert.equal(result.decision,'no-demonstrated-improvement');
  assert.equal(result.improvement,-0.2);
  const repeated=assessComparisons(Array.from({length:12},()=>({...pair(100,50),taskId:'one',category:'one'})),'tokens');
  assert.equal(repeated.distinctTasks,1);
  assert.equal(repeated.promotable,false);
  assert.equal(assessComparisons([pair(0,0)],'tokens').improvement,null);
});
