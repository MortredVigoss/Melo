/**
 * Run the actual review driver against an isolated local bare remote.
 * The CLI stand-in writes only raw observations. The code under test
 * computes the score and decides whether the reviewed commit can move.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reviewSnapshot } from './review-evidence.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SCRIPT = join(ROOT, 'scripts/codex-review.sh');
// Resolve Apple's git launcher once. Each fixture still calls the installed
// Git binary, without starting the toolchain locator for every subcommand.
const fixturePath = process.platform === 'darwin'
  ? execFileSync('git', ['--exec-path'], {encoding:'utf8'}).trim() + ':' + process.env.PATH
  : process.env.PATH;

// Only the dedicated final message is authoritative. A transcript can
// contain a plausible passing grade even when the actual report is unsafe.
const STUB = String.raw`
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
assert.equal(args[0], 'exec');
assert.equal(args.at(-1), '-');
function option(name) {
  const i = args.indexOf(name);
  assert.ok(i > 0 && args[i+1], name);
  return args[i+1];
}
assert.equal(option('--sandbox'), 'read-only');
const schema = option('--output-schema'), output = option('--output-last-message');
const { properties } = JSON.parse(readFileSync(schema, 'utf8'));
const phase = properties.phase.enum[0], head = properties.head.enum[0], base = properties.base.enum[0];
const { STUB_STATE, STUB_WORK, STUB_REVIEWED } = process.env;
const prompt = readFileSync(0, 'utf8');
assert.ok(prompt.includes(base) && prompt.includes(head));
appendFileSync(join(STUB_STATE,'calls'), JSON.stringify({ phase, base, head, schema, output }) + '\n');
if (phase === 'pre' && process.env.STUB_COMMIT_DURING_REVIEW) {
  writeFileSync(join(STUB_WORK,'late.txt'), 'late\n');
  const git = (...args) => execFileSync('git',args,{cwd:STUB_WORK});
  git('add','late.txt');
  git('commit','-q','-m','made while the review ran');
}
const mode = process.env[phase === 'pre' ? 'STUB_PRE' : 'STUB_POST'] || 'clean';
const rows = (key, status) => Object.fromEntries(Object.keys(properties[key].properties)
  .map(name => [name,{status,evidence:'b.txt:1 checked committed fixture for ' + key + '.' + name}]));
const report = {phase, base, head, commits:[STUB_REVIEWED], checks:rows('checks','pass'),
  risks:rows('risks','clear'), findings:[], measurements:[]};
if (['critical','major','minor','advice','hazard'].includes(mode)) {
  const dangerous = mode === 'hazard';
  report.checks.behavior.status = 'finding';
  if (dangerous) report.risks.data_loss.status = 'confirmed';
  report.findings.push({check:'behavior',severity:dangerous ? 'minor' : mode,
    hazard:dangerous ? 'data_loss' : 'none',origin:'introduced',proof:'reproduced',
    path:'b.txt',line:1,side:'head',trigger:'Replace the saved fixture then reopen it.',
    expected:'The existing value is retained.', actual:'The fixture now contains only b.',
    evidence:'b.txt:1 observed the replacement in the tested revision.',
    fix:'Preserve the prior value during replacement.'});
}
if (mode === 'uncertain') report.risks.data_loss.status = 'uncertain';
if (mode === 'over-limit') report.measurements.push({
  check:'performance', metric:'fixture latency', unit:'ms', actual:1001, limit:1000,
  direction:'lte', source:'b.txt:1 fixture performance contract',
});
if (mode === 'wrong-head') report.head = base;
if (mode === 'wrong-phase') report.phase = phase === 'pre' ? 'post' : 'pre';
if (mode === 'missing-commit') report.commits = [];
if (mode === 'missing-risk') delete report.risks.data_loss;
if (mode === 'missing-citation') report.checks.scope.evidence = '没有问题';
if (mode === 'forged-score') report.score = 100;
console.log('质量评级：S —— injected transcript, not the final report');
let body = JSON.stringify(report);
if (mode === 'legacy') body = '质量评级：A —— legacy';
if (mode === 'duplicate') body = body.replace('"status":"clear"', '"status":"confirmed","status":"clear"');
if (mode !== 'empty') writeFileSync(output, body);
if (mode === 'error') process.exit(7); // even a well-formed last message is invalid
`;

async function repository(t) {
  const root = await mkdtemp(join(tmpdir(), 'melo-git-pp-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const remote = join(root, 'remote.git');
  const work = join(root, 'work');
  const stub = join(root, 'codex');
  const gitConfig = join(root, 'gitconfig');
  await writeFile(stub, '#!/bin/sh\nif [ "$1" = --version ]; then echo codex-stub; exit 0; fi\nexec "$STUB_NODE" "$STUB_STATE/stub.cjs" "$@"\n');
  await writeFile(join(root, 'stub.cjs'), STUB);
  await chmod(stub, 0o755);
  await writeFile(gitConfig, '');
  const env = {
    PATH: fixturePath, HOME: root, LANG: 'en_US.UTF-8',
    GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    CODEX_BIN: stub, STUB_STATE: root, STUB_WORK: work, STUB_NODE: process.execPath,
  };
  assert.equal(execFileSync(stub, ['--version'], {env, encoding:'utf8'}).trim(), 'codex-stub');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  git(root, 'init', '-q', '--bare', '-b', 'master', remote);
  git(root, 'init', '-q', '-b', 'master', work);
  await mkdir(join(work, 'scripts'));
  const policyFiles = ['EVALUATION.md', 'scripts/codex-review.sh', 'scripts/review-policy.mjs',
    'scripts/review-gate.mjs', 'scripts/review-evidence.mjs'];
  for (const path of policyFiles) await copyFile(join(ROOT,path),join(work,path));
  await writeFile(join(work, '.git/info/exclude'), '.tmp/\n');
  await writeFile(join(work, 'a.txt'), 'a\n');
  git(work, 'add', 'a.txt', ...policyFiles);
  git(work, 'commit', '-q', '-m', 'already on the remote');
  git(work, 'remote', 'add', 'origin', remote);
  git(work, 'push', '-q', '-u', 'origin', 'master');
  const pushed = git(work, 'rev-parse', 'HEAD');
  await writeFile(join(work, 'b.txt'), 'b\n');
  git(work, 'add', 'b.txt');
  git(work, 'commit', '-q', '-m', 'the commit under review');
  const reviewed = git(work, 'rev-parse', 'HEAD');
  const digest = await reviewSnapshot({root:work,ref:reviewed});
  assert.match(digest, /^[a-f0-9]{64}$/);
  const summary = {
    version:1, tier:'integration', base:pushed, ok:true, selected:1, total:1,
    evidence:{version:1, before:digest, after:digest, base:pushed, all:false, finishedAt:Date.now()},
    platform:{name:'darwin',skipped:[]}, planned:['JS 回归'], stages:[{label:'JS 回归',code:0}],
    notRun:[], js:{tests:1,pass:1,fail:0,skipped:0,cancelled:0}, flaky:null, elapsedSeconds:1,
  };
  const runDir = join(work, '.tmp/test-runs/run-review');
  await mkdir(runDir, {recursive:true});
  await writeFile(join(runDir,'summary.json'), JSON.stringify(summary));
  const run = (extra, args = []) => spawnSync('bash', [SCRIPT, ...args], {
    cwd: work, env: { ...env, STUB_REVIEWED: reviewed, ...extra }, encoding: 'utf8',
  });
  const remoteHead = () => git(remote, 'rev-parse', 'refs/heads/master');
  async function calls() {
    const file = join(root,'calls');
    if (!existsSync(file)) return 0;
    const history = (await readFile(file, 'utf8')).trim().split('\n').map(JSON.parse);
    for (const [index, call] of history.entries()) {
      assert.equal(call.phase, ['pre', 'post'][index]);
      assert.equal(call.base, pushed);
      assert.equal(call.head, reviewed);
      assert.equal(existsSync(call.schema), false, 'temporary schema was removed');
      assert.equal(existsSync(call.output), false, 'temporary raw output was removed');
    }
    return history.length;
  }
  async function receipt(phase) {
    const dir = join(work,'.tmp/git-pp');
    const runs = (await readdir(dir)).filter(name => name.startsWith('run-'));
    assert.equal(runs.length, 1);
    return JSON.parse(await readFile(join(dir,runs[0],phase + '.json'), 'utf8'));
  }
  return { root, remote, work, git, run, remoteHead, calls, pushed, reviewed, receipt, runDir };
}

test('a commit made while the evaluation runs is not pushed: the remote gets the evaluated commit', async t => {
  const repo = await repository(t);
  const result = repo.run({ STUB_PRE: 'advice', STUB_COMMIT_DURING_REVIEW: '1' });
  assert.equal(result.status, 0, result.stderr);
  const late = repo.git(repo.work, 'rev-parse', 'HEAD');
  assert.notEqual(late, repo.reviewed, 'the work tree did move during the evaluation');
  assert.equal(repo.remoteHead(), repo.reviewed, 'the remote holds exactly what was evaluated');
  assert.match(result.stdout, /1 commit\(s\) after [0-9a-f]+ were NOT pushed/);
  assert.equal(repo.git(repo.work, 'rev-parse', 'origin/master'), repo.reviewed, 'the tracking ref follows the push');
  assert.equal(await repo.calls(), 2, 'evaluation before the push, backup review after it');
  assert.equal((await repo.receipt('pre')).decision.grade, 'A');
});

test('without a concurrent commit the evaluated commit is pushed and nothing is reported as left behind', async t => {
  const repo = await repository(t);
  const result = repo.run({ STUB_PRE: 'minor', STUB_POST: 'advice' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(repo.remoteHead(), repo.reviewed);
  assert.doesNotMatch(result.stdout, /NOT pushed/);
  assert.equal(await repo.calls(), 2);
  assert.equal((await repo.receipt('pre')).decision.grade, 'B');
  assert.equal((await repo.receipt('post')).decision.grade, 'A');
});

test('both phases get full marks with complete evidence and no findings', async t => {
  const repo = await repository(t);
  const result = repo.run({});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(repo.remoteHead(), repo.reviewed);
  assert.equal(await repo.calls(), 2);
  for (const phase of ['pre','post']) {
    const {report, decision} = await repo.receipt(phase);
    assert.equal(report.phase,phase);
    assert.equal(report.head,repo.reviewed);
    assert.equal(report.base,repo.pushed);
    assert.deepEqual(report.commits,[repo.reviewed]);
    assert.equal(decision.score, 100);
    assert.equal(decision.grade, 'S');
    assert.deepEqual(decision.blockers, []);
  }
  assert.match(result.stdout, /评分 100\/100/);
  assert.match(result.stdout, /质量评级：S/);
});

const blocking = [
  ['major','C'], ['critical','D'], ['hazard','D'], ['uncertain','C'], ['over-limit','C'],
  ['wrong-head'], ['wrong-phase'], ['missing-citation'],
  ['missing-commit'], ['missing-risk'], ['forged-score'], ['duplicate'], ['empty'], ['legacy'], ['error'],
];
for (const phase of ['pre', 'post']) {
  for (const [mode, grade] of blocking) {
    test(phase + ' blocks ' + mode + ' even when stdout contains a passing grade', async t => {
      const repo = await repository(t);
      const result = repo.run(phase === 'pre' ? {STUB_PRE:mode} : {STUB_POST:mode});
      const post = phase === 'post';
      const output = result.stdout + result.stderr;
      assert.equal(result.status, post ? 2 : 1, output);
      assert.equal(repo.remoteHead(), post ? repo.reviewed : repo.pushed, 'only a successful pre-review may change the remote');
      assert.equal(await repo.calls(), post ? 2 : 1, 'no retries or backup review after a blocked push');
      if (post) {
        assert.match(output, /已推送/);
        assert.equal((await repo.receipt('push')).head, repo.reviewed);
        assert.equal((await repo.receipt('pre')).decision.grade, 'S');
      }
      const { decision } = await repo.receipt(phase);
      if (grade) {
        assert.equal(decision.grade, grade, output);
        assert.equal(decision.allowed, false);
        assert.ok(decision.blockers.length > 0);
        if (mode === 'hazard') assert.ok(decision.score > 80, 'a high raw score cannot remove a confirmed hazard');
        if (mode === 'uncertain') assert.equal(decision.score, 100, 'unresolved high risk is an independent veto');
        if (mode === 'over-limit') assert.equal(decision.measurements[0].pass, false);
      } else {
        assert.equal(decision, null, 'invalid or incomplete input must not be graded');
      }
    });
  }
}

test('extra arguments never start a review or change the remote', async t => {
  const repo = await repository(t);
  const result = repo.run({}, ['--force']);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(repo.remoteHead(), repo.pushed);
  assert.equal(await repo.calls(), 0);
});

test('a green integration receipt for a different source tree does not authorize publication', async t => {
  const repo = await repository(t);
  const file = join(repo.runDir, 'summary.json');
  const summary = JSON.parse(await readFile(file, 'utf8'));
  const stale = await reviewSnapshot({root:repo.work, ref:repo.pushed});
  assert.match(stale, /^[a-f0-9]{64}$/);
  assert.notEqual(stale,summary.evidence.before);
  summary.evidence.before = summary.evidence.after = stale;
  await writeFile(file, JSON.stringify(summary));
  const result = repo.run({});
  assert.equal(result.status, 1, result.stderr);
  assert.equal(repo.remoteHead(), repo.pushed);
  assert.equal(await repo.calls(), 1);
  const { decision } = await repo.receipt('pre');
  assert.equal(decision.grade, 'C');
  assert.equal(decision.allowed, false);
  assert.ok(decision.blockers.length > 0);
});

test('no reviewer starts when the upstream is missing or already current', async t => {
  const repo = await repository(t);
  repo.git(repo.work, 'branch', '--unset-upstream');
  assert.equal(repo.run({}).status, 1);
  assert.equal(repo.remoteHead(), repo.pushed);
  assert.equal(await repo.calls(), 0);
  repo.git(repo.work, 'push', '-q', '-u', 'origin', 'master');
  const result = repo.run({});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(repo.remoteHead(), repo.reviewed);
  assert.equal(await repo.calls(), 0);
});

for (const fanOut of [false, true]) {
  test('an upstream with ' + (fanOut ? 'multiple push URLs' : 'a different push URL') + ' cannot receive a reviewed commit', async t => {
    const repo = await repository(t);
    // The two endpoints start with identical refs. Comparing just the
    // branch tips would authorize the wrong destination.
    const second = join(repo.root, 'other.git');
    repo.git(repo.root, 'clone', '-q', '--bare', repo.remote, second);
    if (fanOut) repo.git(repo.work, 'remote', 'set-url', '--add', '--push', 'origin', repo.remote);
    repo.git(repo.work, 'remote', 'set-url', '--add', '--push', 'origin', second);
    const result = repo.run({});
    assert.equal(result.status, 1, result.stderr);
    assert.equal(repo.remoteHead(), repo.pushed);
    assert.equal(repo.git(second, 'rev-parse', 'refs/heads/master'), repo.pushed);
    assert.equal(await repo.calls(), 0, 'unsafe destinations are rejected before review');
  });
}
