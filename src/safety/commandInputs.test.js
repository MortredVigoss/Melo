import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, link, mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { commandInputs } from './commandInputs.js';

async function folder(t, files) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'melo-inputs-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) { await mkdir(dirname(join(root, name)), { recursive: true }); await writeFile(join(root, name), content); }
  return { root, names: async command => (await commandInputs(command, root)).map(([name]) => name) };
}

test('a file that the command only writes is not one of its inputs', async t => {
  const { names } = await folder(t, { 'out.log': 'x', 'other.log': 'x', 'a b.log': 'x', 'logs/out.log': 'x', 'main.sh': 'true\n', 'tools/main.sh': 'true\n', 'tools/out.log': 'x' });
  for (const [command, expected] of [
    ['date >> out.log', []], ['date > ./out.log', []], ['date>out.log', []], ['date &>> "out.log"', []],
    ['printf "%s\\n" "Done!" >> out.log', []],
    ['bash main.sh >> out.log 2>&1', ['main.sh']], ['bash main.sh > out.log 2> other.log', ['main.sh']],
    ['> out.log bash main.sh', ['main.sh']],
    ['bash main.sh | tee -a out.log other.log', ['main.sh']],
    ['date >> "a b.log"', []],
    ['mkdir -p logs && date >> logs/out.log', []],
    ['cd tools && ./main.sh >> out.log', ['main.sh', 'tools/main.sh']],
  ]) assert.deepEqual(await names(command), expected, command);
});

test('a file that the command also reads, runs or hands on stays an input', async t => {
  const { names } = await folder(t, { 'out.log': 'x', 'part.sh': 'true\n', 'lib/part.txt': 'x' });
  for (const command of [
    'date >> out.log; cat out.log', 'cat < out.log >> out.log', 'cat ./out.log > out.log', 'sort -o out.log lib/../out.log > out.log',
    'date > out.log && bash out.log', 'date > out.log; . ./out.log', 'date >> out.log; source out.log', 'FILE=out.log env >> out.log',
    'date | tee out.log && sh out.log', 'date > out.log; cp out.log copy', 'date >> out.log; grep -r x .',
  ]) assert.ok((await names(command)).includes('out.log'), command);
  for (const command of ['date > lib/part.txt; tar cf all.tar lib', 'cd lib && date >> part.txt && grep -r x .']) assert.ok((await names(command)).includes('lib/part.txt'), command);
});

test('when it is not certain what a command does with the file, the file stays an input', async t => {
  const { names } = await folder(t, { 'out.log': 'x' });
  for (const command of [
    'name=out; date >> out.log; cat $name.log', 'date >> out.log; cat *.log', 'date >> out.log; cat ou?.log', 'date >> out.log; cat out.{log,txt}',
    'date >> out.log; cat ou\\t.log', '(date) >> out.log', 'cat <<END >> out.log\nx\nEND', 'date >> out.log; ls | xargs cat', 'ls | bash >> out.log',
    'date >> out.log; eval "cat ou""t.log"', 'date >> out.log #', 'date >> out.log "', 'date >| out.log',
  ]) assert.deepEqual(await names(command), ['out.log'], command);
});

test('output that could be loaded, started or reached by another name stays an input', async t => {
  const { root, names } = await folder(t, { 'module.py': 'x', 'Makefile': 'all:\n', 'started': 'x', 'real.log': 'x', 'first.log': 'x', 'state.txt': 'x', 'free.txt': 'x', 'main.sh': '. "./State.txt"\n' });
  await chmod(join(root, 'started'), 0o755);
  await symlink(join(root, 'real.log'), join(root, 'alias.log'));
  await link(join(root, 'first.log'), join(root, 'second.log'));
  // The build file is always an input, under every name that opens it: a Mac's folder finds it as `makefile` too.
  const build = ['Makefile'];
  try {
    const alias = await stat(join(root, 'makefile'));
    assert.equal(alias.ino, (await stat(join(root, 'Makefile'))).ino);
    build.push('makefile');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  assert.deepEqual(await names('date'), build);
  const extra = async command => (await names(command)).filter(name => ![...build, 'main.sh'].includes(name));
  assert.deepEqual(await extra('python3 -m module >> module.py'), ['module.py']);
  assert.deepEqual(await extra('date >> started'), ['started']);
  assert.deepEqual(await extra('date >> alias.log'), ['alias.log']);
  assert.deepEqual(await extra('date >> second.log'), ['second.log']);
  assert.deepEqual(await extra('bash main.sh >> state.txt'), ['state.txt'], 'the script names its own output');
  assert.deepEqual(await extra('bash main.sh >> free.txt'), []);
  assert.ok((await names('make >> Makefile')).includes('Makefile'));
});

test('a changed input is still told apart, also when its name holds a space', async t => {
  const { root } = await folder(t, { 'main part.sh': 'true\n', 'out.log': 'x' });
  const command = 'bash "main part.sh" >> out.log', before = await commandInputs(command, root);
  await writeFile(join(root, 'out.log'), 'more');
  assert.deepEqual(await commandInputs(command, root), before);
  await writeFile(join(root, 'main part.sh'), 'false\n');
  assert.notDeepEqual(await commandInputs(command, root), before);
});
