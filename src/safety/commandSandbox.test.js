import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bashTool } from '../tools/builtins/bashTool.js';
import { createRequestContext } from '../runtime/requestContext.js';
import { runWithRequestContext } from '../runtime/requestScope.js';
import { runLocalCommand } from '../services/workspace/workspaceMutations.js';
import { createChat } from '../services/chat/chatMutations.js';
import { commandPolicy, policyAllows, refusedPaths, sandboxedCommand, sandboxSupport } from './commandSandbox.js';
import { createUnattendedAuthority } from './unattended.js';
import { resolveFileSafety, _clearPendingForTests } from './fileSafetyGate.js';

const REPOSITORY = fileURLToPath(new URL('../../', import.meta.url));
const exists = path => access(path).then(() => true, () => false);
const KEY = 'fake-key-for-this-test';

// An ordinary outside file must be readable but not writable. A checkout
// under ~/.codex is hidden, and a checkout under the system temp folder is writable.
async function places(t) {
  const temp = tmpdir(), home = homedir(), env = { ...process.env };
  const meloHome = await realpath(await mkdtemp(join(temp, 'melo-sandbox-home-')));
  t.after(() => rm(meloHome, { recursive: true, force: true }));
  const workspacePath = join(meloHome, 'workspaces', 'chats', 'one');
  const policy = commandPolicy({ workspacePath, meloHome, home, env });
  const base = [join(REPOSITORY, '.tmp'), home].find(path =>
    policyAllows(policy, path, 'read') && !policyAllows(policy, path, 'write'));
  assert.ok(base, 'a read-only location is required to exercise the system sandbox');
  if (base !== home) await mkdir(base, { recursive: true });
  const outside = await realpath(await mkdtemp(join(base, '.melo-sandbox-outside-')));
  t.after(() => rm(outside, { recursive: true, force: true }));
  assert.equal(policyAllows(policy, outside, 'read'), true);
  assert.equal(policyAllows(policy, outside, 'write'), false);
  await mkdir(workspacePath, { recursive: true });
  await mkdir(join(meloHome, 'desktop', 'skills'), { recursive: true });
  await writeFile(join(meloHome, 'config.json'), JSON.stringify({ apiKey: KEY }));
  await writeFile(join(meloHome, 'desktop', 'skills', 'guide.txt'), 'a skill');
  return { outside, meloHome, workspacePath };
}

test('the working folder, temporary folders and tool caches can be written, keys and sign-ins can be neither read nor written', () => {
  for (const platform of ['darwin', 'linux']) {
    const home = '/nowhere/user', workspacePath = `${home}/project`, meloHome = `${home}/melo-data`;
    const policy = commandPolicy({ workspacePath, meloHome, home, platform, env: { GOCACHE: '/nowhere/go-cache', XDG_CACHE_HOME: home, PIP_CACHE_DIR: `${meloHome}/desktop`, CODEX_HOME: '/nowhere/codex' } });
    const allowed = path => [policyAllows(policy, path, 'read'), policyAllows(policy, path, 'write')];
    assert.deepEqual(allowed(`${workspacePath}/src/a.js`), [true, true]);
    assert.deepEqual(allowed(join(tmpdir(), 'x')), [true, true]);
    assert.deepEqual(allowed(`${home}/.npm/_cacache/x`), [true, true]);
    assert.deepEqual(allowed('/nowhere/go-cache/x'), [true, true], 'a cache that was moved');
    assert.deepEqual(allowed(`${home}/other/file`), [true, false]);
    assert.deepEqual(allowed(`${workspacePath}-next/file`), [true, false], 'a folder whose name only starts the same');
    assert.deepEqual(allowed(`${home}/.zshrc`), [true, false], 'a cache variable that names the home folder opens nothing');
    for (const path of [`${homedir()}/.ssh/id`, `${home}/.git-credentials`, `${home}/.codex/worktrees/example/.tmp/kept`, `${home}/.gradle/gradle.properties`, `${meloHome}/config.json`, `${meloHome}/desktop/state.json`, '/nowhere/codex/auth.json']) assert.deepEqual(allowed(path), [false, false], path);
    assert.deepEqual(allowed(`${meloHome}/desktop/skills/one/SKILL.md`), [true, false]);
  }
});

test('a working folder inside a hidden one stays usable, and a hidden folder inside the working folder stays hidden', () => {
  const inside = commandPolicy({ workspacePath: '/nowhere/data/workspaces/one', meloHome: '/nowhere/data', home: '/nowhere/user' });
  assert.equal(policyAllows(inside, '/nowhere/data/workspaces/one/a', 'write'), true);
  assert.equal(policyAllows(inside, '/nowhere/data/workspaces/two/a', 'read'), false);
  const around = commandPolicy({ workspacePath: '/nowhere/app', meloHome: '/nowhere/app/.data', home: '/nowhere/user' });
  assert.equal(policyAllows(around, '/nowhere/app/a', 'write'), true);
  assert.equal(policyAllows(around, '/nowhere/app/.data/config.json', 'read'), false);
});

test('a failure counts as the sandbox only when the refused path is one it refuses', () => {
  const policy = commandPolicy({ workspacePath: '/nowhere/work', meloHome: '/nowhere/data', home: '/nowhere/user', platform: 'linux' });
  const refused = text => refusedPaths(text, { policy, cwd: '/nowhere/work' });
  assert.deepEqual(refused("touch: cannot touch '/nowhere/with space/a': Read-only file system"), ['/nowhere/with space/a']);
  assert.deepEqual(refused('cp: /nowhere/else/a: Operation not permitted'), ['/nowhere/else/a']);
  assert.deepEqual(refused('bash: line 1: ../else/a: Read-only file system'), ['/nowhere/else/a']);
  assert.deepEqual(refused("Error: EPERM: operation not permitted, open '/nowhere/else/a'"), ['/nowhere/else/a']);
  assert.deepEqual(refused('cp: /nowhere/with space/a: Operation not permitted'), ['/nowhere/with space/a']);
  assert.deepEqual(refused('open /nowhere/else/a: operation not permitted'), ['/nowhere/else/a']);
  assert.deepEqual(refused('tool: Operation not permitted'), [], 'refused without a name');
  assert.equal(refused("rm: cannot remove '/nowhere/work/a': Operation not permitted"), null, 'a path the sandbox allows');
  assert.equal(refused("cat: /nowhere/else/a: No such file or directory"), null);
  assert.equal(refused("cat: /nowhere/else/a: Permission denied"), null);
  assert.equal(refused('Tests failed: 3'), null);
  assert.equal(refused(`noise EPERM\n${'line\n'.repeat(40)}`), null, 'an early line without a path says nothing about the end');
});

// ── The real thing ──────────────────────────────────────────────────────

const support = sandboxSupport();
const real = { skip: support.kind ? false : `no sandbox on this machine (${support.reason})`, timeout: 60_000 };

test('macOS always has a sandbox', { skip: process.platform !== 'darwin' }, t => {
  assert.equal(support.kind, 'sandbox-exec');
  t.diagnostic(support.options ? `rules in use: ${JSON.stringify(support.options)}` : 'every rule is in use');
});

test('the system itself refuses what the policy refuses', real, async t => {
  const { outside, ...place } = await places(t);
  const run = command => {
    const { file, args } = sandboxedCommand(command, place);
    const done = spawnSync(file, args, { cwd: place.workspacePath, encoding: 'utf8' });
    return { ok: done.status === 0, text: done.stdout + done.stderr };
  };
  assert.equal(run('echo one > a.txt && mkdir -p b && mv a.txt b/ && cat b/a.txt').text, 'one\n');
  assert.equal(run(`echo x > "${join(tmpdir(), `sandbox-${process.pid}`)}" && rm "${join(tmpdir(), `sandbox-${process.pid}`)}"`).ok, true);
  assert.equal(run('echo x > /dev/null').ok, true);
  assert.equal(run(`${JSON.stringify(process.execPath)} -e "require('fs').realpathSync('.'); process.stdout.write(process.cwd())"`).text, place.workspacePath);

  await writeFile(join(outside, 'kept'), 'kept');
  assert.equal(run(`cat "${outside}/kept"`).text, 'kept', 'reading elsewhere stays possible');
  for (const command of [`echo x > "${outside}/new"`, `echo x > "${outside}/kept"`, `rm "${outside}/kept"`, `ln -s "${outside}" way && echo x > way/new`]) assert.equal(run(command).ok, false, command);
  assert.equal(await readFile(join(outside, 'kept'), 'utf8'), 'kept');
  assert.equal(await exists(join(outside, 'new')), false);

  const config = join(place.meloHome, 'config.json');
  for (const command of [`cat "${config}"`, `cp "${config}" copy; cat copy`, `ln "${config}" link; cat link`, `mv "${place.meloHome}" "${place.meloHome}-moved"; cat "${place.meloHome}-moved/config.json"`]) {
    const result = run(command);
    assert.equal(result.ok, false, command);
    assert.ok(!result.text.includes(KEY), command);
  }
  assert.ok(!run(`ls "${place.meloHome}"`).text.includes('config.json'));
  assert.equal(run(`echo x > "${config}"`).ok, false);
  assert.match(await readFile(config, 'utf8'), new RegExp(KEY));
  assert.equal(run(`cat "${place.meloHome}/desktop/skills/guide.txt"`).text, 'a skill');
  assert.equal(run(`echo x > "${place.meloHome}/desktop/skills/guide.txt"`).ok, false);
});

test("a command cannot read the variables of Melo's own process", { ...real, skip: real.skip || (process.platform === 'linux' ? false : 'Linux only') }, async t => {
  const place = await places(t);
  const { file, args } = sandboxedCommand(`cat /proc/${process.pid}/environ`, place);
  assert.notEqual(spawnSync(file, args, { cwd: place.workspacePath }).status, 0);
});

test('a command cannot have launchd run something outside', { skip: process.platform !== 'darwin' }, async t => {
  const place = await places(t);
  const { file, args } = sandboxedCommand('/bin/launchctl version', place);
  assert.notEqual(spawnSync(file, args, { cwd: place.workspacePath }).status, 0);
});

// ── Through the tool, with the cards ────────────────────────────────────

// `answers` are given in the order of the cards; more cards than answers fail the run.
async function tool(place, { answers = [], config = {}, unattended } = {}) {
  _clearPendingForTests();
  const cards = [], left = [...answers];
  const sseEmitter = (event, payload) => {
    if (event !== 'tool_permission') return;
    cards.push(payload);
    queueMicrotask(() => resolveFileSafety(payload.requestId, left.shift() ?? 'deny'));
  };
  const context = { ...createRequestContext({ chatId: 'chat-sandbox', home: place.meloHome }), ...(unattended ? { unattended } : {}) };
  const run = args => runWithRequestContext(context, () => bashTool.run(args, { ...place, config, chatId: 'chat-sandbox', sseEmitter }));
  return { cards, run, operations: () => cards.map(card => card.operation) };
}

test('a build in the working folder asks once and works as before', real, async t => {
  const place = await places(t);
  await writeFile(join(place.workspacePath, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { build: 'mkdir -p dist && echo built > dist/out.txt' } }));
  const { cards, run } = await tool(place, { answers: ['once'] });
  const built = await run({ command: 'npm run build' });
  assert.equal(built.ok, true, built.output);
  assert.equal(await readFile(join(place.workspacePath, 'dist/out.txt'), 'utf8'), 'built\n');
  assert.deepEqual(cards.map(card => [card.operation, card.sandbox]), [['bash', 'on']]);
});

test('an approved command that writes elsewhere is stopped, and runs outside only after a second yes', real, async t => {
  const { outside, ...place } = await places(t);
  const target = join(outside, 'file.txt'), command = `echo written > "${target}"`;
  const refused = await tool(place, { answers: ['once', 'deny'] });
  const stopped = await refused.run({ command });
  assert.deepEqual(refused.operations(), ['bash', 'bash_outside_sandbox']);
  assert.deepEqual([refused.cards[1].refusedPaths, refused.cards[1].alreadyRan, refused.cards[1].persistentAllowed, refused.cards[1].taskScope], [[target], true, false, null]);
  assert.equal(stopped.code, 'SANDBOX_REFUSED');
  assert.equal(await exists(target), false);

  const allowed = await tool(place, { answers: ['once', 'once', 'once', 'deny'] });
  assert.equal((await allowed.run({ command })).ok, true);
  assert.equal(await readFile(target, 'utf8'), 'written\n');
  await rm(target);
  await allowed.run({ command });
  assert.deepEqual(allowed.operations(), ['bash', 'bash_outside_sandbox', 'bash', 'bash_outside_sandbox'], 'the yes was for one run');
  assert.equal(await exists(target), false);
});

test('a command that went on after a refusal is not repeated by itself', real, async t => {
  const { outside, ...place } = await places(t);
  const { run, operations } = await tool(place, { answers: ['once'] });
  const result = await run({ command: `echo x > "${outside}/a"; echo went on` });
  assert.equal(result.ok, true);
  assert.match(result.output, /The sandbox refused part of this command/);
  assert.deepEqual(operations(), ['bash']);
});

test('a command that asks to leave the sandbox gets one card, and a no runs nothing', real, async t => {
  const { outside, ...place } = await places(t);
  const command = `echo x > "${outside}/a"`;
  const no = await tool(place, { answers: ['deny'] });
  assert.equal((await no.run({ command, outside_sandbox: true })).meta.executionStarted, false);
  assert.deepEqual(no.operations(), ['bash_outside_sandbox']);
  assert.equal(await exists(join(outside, 'a')), false);
  const yes = await tool(place, { answers: ['once'] });
  assert.equal((await yes.run({ command, outside_sandbox: true })).ok, true);
  assert.deepEqual(yes.operations(), ['bash_outside_sandbox']);
  assert.equal(await exists(join(outside, 'a')), true);
});

test('without the user a stopped command waits and never leaves the sandbox', real, async t => {
  const { outside, ...place } = await places(t);
  const command = `echo x > "${outside}/a"`;
  for (const outside_sandbox of [false, true]) {
    const unattended = createUnattendedAuthority({ root: place.workspacePath, commands: [{ command, inputs: [] }] });
    const { cards, run } = await tool(place, { unattended });
    assert.equal((await run({ command, outside_sandbox })).ok, false);
    assert.equal(cards.length, 0);
    assert.deepEqual(unattended.waiting(), [{ operation: 'bash_outside_sandbox', target: command }]);
    assert.equal(await exists(join(outside, 'a')), false);
  }
});

test('a fixed project command from the approval queue runs inside the sandbox too', real, async t => {
  const { outside, meloHome } = await places(t);
  await runWithRequestContext(createRequestContext({ home: meloHome }), async () => {
    const chatId = (await createChat({ mode: 'chat', projectId: null })).activeChat.id;
    const folder = join(meloHome, 'workspaces', 'chats', chatId);
    await mkdir(folder, { recursive: true });
    const build = async script => {
      await writeFile(join(folder, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { build: script } }));
      return (await runLocalCommand({ templateId: 'npm-build', projectId: null, chatId })).commandRun;
    };
    assert.equal((await build('echo built > out.txt')).success, true);
    assert.equal(await readFile(join(folder, 'out.txt'), 'utf8'), 'built\n');
    const stopped = await build(`echo x > '${outside}/a'`);
    assert.equal(stopped.success, false);
    assert.match(stopped.output, /The system sandbox refused part of this command/);
    assert.equal(await exists(join(outside, 'a')), false);
  });
});

test('switched off, or on a machine without one, a command runs as it did before', async t => {
  const { outside, ...place } = await places(t);
  const { cards, run } = await tool(place, { answers: ['once'], config: { behavior: { commandSandbox: false } } });
  assert.equal((await run({ command: `echo x > "${outside}/a"` })).ok, true);
  assert.deepEqual(cards.map(card => [card.operation, card.sandbox]), [['bash', 'off']]);
  assert.equal(await exists(join(outside, 'a')), true);
});
