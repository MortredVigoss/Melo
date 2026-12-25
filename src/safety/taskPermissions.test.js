import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, writeFile, readFile, stat, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequestContext } from '../runtime/requestContext.js';
import { runWithRequestContext } from '../runtime/requestScope.js';
import { createRunBudget } from '../runtime/runBudget.js';
import { createTurnEffects } from '../runtime/turnEffects.js';
import { resolveFileSafety, endTaskPermissions, forgetTaskDenials, requestBashOp, requestMove } from './fileSafetyGate.js';
import { fileWriteTool } from '../tools/builtins/fileWriteTool.js';
import { fileEditTool } from '../tools/builtins/fileEditTool.js';
import { fileDeleteTool } from '../tools/builtins/fileDeleteTool.js';
import { executeTool } from '../tools/executor.js';
import { recommendedCapabilities } from '../domain/agent/capabilities.js';

async function fixture(fn) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'melo-task-grant-')));
  const workspace = join(root, 'workspace'), home = join(root, 'home');
  await mkdir(workspace); await mkdir(home);
  const identity = await stat(workspace);
  const context = { ...createRequestContext({ home, chatId: 'task-chat', workspacePath: workspace }), permissionScope: { role: 'main', project: null, workspace: { path: workspace, device: String(identity.dev), inode: String(identity.ino) } } };
  const calls = [], decisions = [];
  const options = { workspacePath: workspace, chatId: context.chatId, sseEmitter: (event, payload) => {
    if (event !== 'tool_permission') return;
    calls.push(payload);
    const scope = decisions.shift() || 'deny';
    const result = resolveFileSafety(payload.requestId, scope);
    if (result.ok === false) resolveFileSafety(payload.requestId, 'deny');
  } };
  try { await fn({ root, workspace, context, options, calls, decisions }); }
  finally { endTaskPermissions(context); await rm(root, { recursive: true, force: true }); }
}

test('explicit task grant covers ordinary workspace edits and expires at task end', async () => fixture(async f => {
  await writeFile(join(f.workspace, 'a.txt'), 'old'); await writeFile(join(f.workspace, 'b.txt'), 'old');
  f.decisions.push('task');
  await runWithRequestContext(f.context, async () => {
    assert.equal((await fileWriteTool.run({ path: 'a.txt', content: 'new' }, f.options)).ok, true);
    assert.equal((await fileEditTool.run({ path: 'b.txt', old_string: 'old', new_string: 'new' }, f.options)).ok, true);
    assert.equal(f.calls.length, 1); assert.equal(f.calls[0].taskScope.kind, 'workspace-write');
    endTaskPermissions(f.context);
    assert.equal((await fileWriteTool.run({ path: 'a.txt', content: 'again' }, f.options)).ok, false);
    assert.equal(f.calls.length, 2);
  });
  assert.equal(await readFile(join(f.workspace, 'b.txt'), 'utf8'), 'new');
}));

test('task grant cannot cross runs, Agents, symlinks or workspace boundaries', async () => fixture(async f => {
  await writeFile(join(f.workspace, 'a.txt'), 'old');
  await writeFile(join(f.root, 'outside.txt'), 'outside');
  await symlink(join(f.root, 'outside.txt'), join(f.workspace, 'link.txt'));
  f.decisions.push('task');
  await runWithRequestContext(f.context, async () => { assert.equal((await fileWriteTool.run({ path: 'a.txt', content: 'first' }, f.options)).ok, true); });
  for (const [context, path] of [
    [{ ...f.context, runId: 'another-run' }, 'a.txt'],
    [{ ...f.context, permissionScope: { ...f.context.permissionScope, role: 'another-agent' } }, 'a.txt'],
    [f.context, join(f.root, 'outside.txt')], [f.context, 'link.txt'],
  ]) await runWithRequestContext(context, async () => { assert.equal((await fileWriteTool.run({ path, content: 'forbidden' }, f.options)).ok, false); });
  assert.equal(f.calls.length, 4, 'the symlink targets an already denied file, so it stays denied without another prompt'); assert.equal(await readFile(join(f.root, 'outside.txt'), 'utf8'), 'outside');
}));

test('denial never adds a grant; delete cannot obtain a task grant', async () => fixture(async f => {
  await writeFile(join(f.workspace, 'a.txt'), 'old');
  await runWithRequestContext(f.context, async () => {
    assert.equal((await fileWriteTool.run({ path: 'a.txt', content: 'denied' }, f.options)).ok, false);
    assert.equal((await fileWriteTool.run({ path: 'a.txt', content: 'again' }, f.options)).ok, false);
    f.decisions.push('task');
    const result = await fileDeleteTool.run({ paths: ['a.txt'] }, f.options);
    assert.equal(result.ok, false); assert.equal(f.calls.at(-1).taskScope, null);
  });
  assert.equal(await readFile(join(f.workspace, 'a.txt'), 'utf8'), 'old');
}));

test('a later task grant cannot override an earlier denied file effect', async () => fixture(async f => {
  await writeFile(join(f.workspace, 'denied.txt'), 'original'); await writeFile(join(f.workspace, 'allowed.txt'), 'old');
  await runWithRequestContext(f.context, async () => {
    assert.equal((await fileWriteTool.run({ path: 'denied.txt', content: 'denied' }, f.options)).ok, false);
    f.decisions.push('task');
    assert.equal((await fileWriteTool.run({ path: 'allowed.txt', content: 'allowed' }, f.options)).ok, true);
    assert.equal((await fileEditTool.run({ path: 'denied.txt', old_string: 'original', new_string: 'bypass' }, f.options)).ok, false);
  });
  assert.equal(f.calls.length, 2, 'denied effect is not prompted again through another write tool');
  assert.equal(await readFile(join(f.workspace, 'denied.txt'), 'utf8'), 'original');
}));

test('production executor uses one file consent and still enforces an explicit tool deny', async () => fixture(async f => {
  await writeFile(join(f.workspace, 'a.txt'), 'old'); await writeFile(join(f.workspace, 'b.txt'), 'old');
  const context = { ...f.context, turnBinding: { role: 'main', project: null }, capabilityScope: { agentId: 'main', capabilities: recommendedCapabilities('main'), source: 'turn' } };
  f.decisions.push('task');
  await runWithRequestContext(context, async () => {
    const result = await executeTool(fileWriteTool, { path: 'a.txt', content: 'new' }, f.options);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal((await executeTool(fileEditTool, { path: 'b.txt', old_string: 'old', new_string: 'new' }, f.options)).ok, true);
    assert.equal(f.calls.length, 1); assert.equal(f.calls[0].kind, 'file_safety');
    await writeFile(join(context.home, 'config.json'), JSON.stringify({ toolPermissionRules: [{ toolId: 'file_write', action: 'deny' }] }));
    const denied = await executeTool(fileWriteTool, { path: 'a.txt', content: 'blocked' }, f.options);
    assert.equal(denied.error, 'PERMISSION_DENIED'); assert.equal(f.calls.length, 1);
  });
  assert.equal(await readFile(join(f.workspace, 'a.txt'), 'utf8'), 'new');
}));

// A member runs in the context of the lead with its own budget and its own Agent.
const memberOf = context => ({ ...context, budget: createRunBudget(), permissionScope: { ...context.permissionScope, role: 'member' } });
const ask = (f, context, command, more = {}) => runWithRequestContext(context, () => requestBashOp({ command, risks: [{ kind: 'unknown' }], ...f.options, effectiveCwd: f.workspace, realCwd: f.workspace, cwdInsideWorkspace: true, ...more }));
const refused = { code: 'FILE_SAFETY_DENIED' };

test('what the user refused to one Agent is refused to every Agent of the run, and only there', async () => fixture(async f => {
  const lead = { ...f.context, turnEffects: createTurnEffects() }, member = memberOf(lead);
  await assert.rejects(ask(f, member, 'touch a'), refused);
  await assert.rejects(ask(f, lead, 'touch a'), refused);
  await assert.rejects(ask(f, memberOf(lead), 'touch a', { outsideSandbox: { ran: false } }), refused);
  assert.equal(f.calls.length, 1, 'one question for one command, also outside the sandbox');
  await assert.rejects(ask(f, lead, 'touch b'), refused);
  assert.equal(f.calls.length, 2, 'another command is another question');
  f.decisions.push('once');
  await ask(f, { ...lead, requestId: 'next', runId: 'next', turnEffects: createTurnEffects() }, 'touch a');
  assert.equal(f.calls.length, 3, 'the next message asks again');
  f.decisions.push('once');
  forgetTaskDenials(lead);
  await ask(f, member, 'touch a');
  assert.equal(f.calls.length, 4, 'words the user adds to the run may ask for it again');
}));

test('an approval is never shared between the Agents of a run', async () => fixture(async f => {
  await writeFile(join(f.workspace, 'a.txt'), 'old');
  const lead = { ...f.context, turnEffects: createTurnEffects() };
  f.decisions.push('task');
  assert.equal((await runWithRequestContext(memberOf(lead), () => fileWriteTool.run({ path: 'a.txt', content: 'member' }, f.options))).ok, true);
  assert.equal((await runWithRequestContext(lead, () => fileWriteTool.run({ path: 'a.txt', content: 'lead' }, f.options))).ok, false);
  assert.equal(f.calls.length, 2);
}));

test('a refusal also answers the same question that another member has already put', async () => fixture(async f => {
  const lead = { ...f.context, turnEffects: createTurnEffects() }, cards = [], closed = [];
  const options = { sseEmitter: (event, payload) => { (event === 'tool_permission' ? cards : closed).push(payload); } };
  const asked = [memberOf(lead), memberOf(lead)].map(context => ask(f, context, 'touch a', options)), other = ask(f, lead, 'touch b', options);
  await Promise.all([...asked.map(question => assert.rejects(question, refused)), (async () => {
    while (cards.length < 3) await new Promise(setImmediate);
    const [first, second] = cards.filter(card => card.command === 'touch a'), open = cards.find(card => card.command === 'touch b');
    runWithRequestContext(lead, () => resolveFileSafety(first.requestId, 'deny'));
    assert.deepEqual(closed.map(row => row.requestId), [second.requestId], 'only the same question is closed');
    runWithRequestContext(lead, () => resolveFileSafety(open.requestId, 'once'));
  })()]);
  await other;
}));

test('refusing one move does not refuse another', async () => fixture(async f => {
  for (const name of ['a', 'b']) await writeFile(join(f.workspace, name), name);
  const move = name => runWithRequestContext(f.context, () => requestMove({ src: name, dst: `${name}.moved`, baseDir: f.workspace, ...f.options }));
  await assert.rejects(move('a'), refused);
  await assert.rejects(move('a'), refused);
  assert.equal(f.calls.length, 1);
  await assert.rejects(move('b'), refused);
  assert.equal(f.calls.length, 2);
}));

test('commands that differ only at their end are two questions, and the card holds each of them whole', async () => fixture(async f => {
  const common = `cat > report.txt <<'EOF'\n${'a line of the report\n'.repeat(400)}EOF\n`;
  for (const command of [`${common}touch a`, `${common}touch b`]) {
    await assert.rejects(ask(f, f.context, command), refused);
    assert.equal(f.calls.at(-1).command, command);
    await assert.rejects(ask(f, f.context, command + '\n', { outsideSandbox: { ran: true } }), refused);
    assert.equal(f.calls.at(-1).command, command + '\n');
  }
  assert.equal(f.calls.length, 4);
}));

test('the card of a write or an edit holds all of the new text, and says what is left out of the old one', async () => fixture(async f => {
  const long = (word, count = 3000) => Array.from({ length: count }, (_, i) => `${word} ${i}`).join('\n');
  const card = async (tool, args) => { await runWithRequestContext({ ...f.context, runId: String(f.calls.length) }, () => tool.run(args, f.options)); return f.calls.at(-1); };
  assert.equal((await card(fileWriteTool, { path: 'new.txt', content: long('new') })).contentPreview, long('new'));

  await writeFile(join(f.workspace, 'a.txt'), `same\n${long('old')}\nend`);
  const written = await card(fileWriteTool, { path: 'a.txt', content: `same\n${long('new')}\nend` });
  assert.ok(written.diffPreview.includes(`--- BEGIN NEW ---\n${long('new')}\n... (1 unchanged lines)`));
  assert.ok(written.diffPreview.includes('... (1 unchanged lines)\n--- BEGIN OLD ---\nold 0\n'));
  assert.equal(written.diffHidden, long('old').length - 20_000);

  const edited = await card(fileEditTool, { path: 'a.txt', old_string: long('old'), new_string: long('new') });
  for (const text of [long('old'), long('new')]) assert.ok(edited.diffPreview.includes(text));
}));
