import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { GENERATORS } from './check-quick.js';

test('every registered JS generator is checked, with the command its registration names', async () => {
  const { implicit } = JSON.parse(await readFile(new URL('../architecture/modules.json', import.meta.url), 'utf8'));
  // The phone scene is built by a Python script; the shared rendering preflight checks it.
  const registered = implicit.filter(item => item.kind === 'generator' && /\.m?js$/.test(item.generator));
  assert.ok(registered.length);
  const commands = new Map(GENERATORS);
  for (const { generator, command } of registered) assert.equal(commands.get(generator), command, generator);
});

test('the CLI names each new audit hit and each stale output with its fix, and passes once they are gone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'melo-check-quick-'));
  const put = async (path, text) => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); };
  const run = () => spawnSync(process.execPath, ['scripts/check-quick.js'], { cwd: root, encoding: 'utf8' });
  try {
    await put('package.json', '{"type":"module"}');
    for (const name of ['check-quick.js', 'ci-audit-inventory.mjs', 'audit-inventory.mjs']) await put(`scripts/${name}`, await readFile(new URL(name, import.meta.url)));
    for (const [script] of GENERATORS) await put(script, '');
    await put('src/example.js', '// TODO: known\n');
    execFileSync(process.execPath, ['scripts/audit-inventory.mjs', '--json-only'], { cwd: root });
    const clean = run();
    assert.equal(clean.status, 0, clean.stderr);

    // The same line twice: only the added copy is new.
    await put('src/example.js', '// TODO: known\nconst x = 1;\n// TODO: known\n');
    const [stale, command] = GENERATORS[0];
    await put(stale, "if (process.argv.includes('--check')) throw new Error('output is stale');");
    const failed = run();
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /new H20 src\/example\.js:3 /);
    assert.doesNotMatch(failed.stderr, /example\.js:1 /);
    assert.match(failed.stderr, /Error: output is stale/);
    assert.ok(failed.stderr.includes(`修复：运行 ${command}`));
    assert.equal(failed.stderr.match(/✗/g).length, 2, 'checks that pass are not listed');

    await put('src/example.js', '// TODO: known\n');
    await put(stale, '');
    assert.equal(run().status, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});
