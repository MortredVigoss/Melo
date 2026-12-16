import test from 'node:test';
import assert from 'node:assert/strict';
import { command, requireSuccess } from './process.js';
import { createGit } from './git.js';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test('successful machine output ignores diagnostics and decodes each pipe independently', async () => {
  const r = await command(process.execPath, ['-e', `
    const text = Buffer.from('花');
    process.stdout.write(text.subarray(0, 1));
    setTimeout(() => process.stderr.write('warning\\n'), 15);
    setTimeout(() => process.stdout.write(text.subarray(1)), 30);
  `]);
  assert.equal(requireSuccess(r), '花');
  assert.equal(r.stderr, 'warning\n');
  assert.match(r.output, /warning/);
  assert.match(r.output, /花/);
});

test('command failures retain diagnostics and share one output limit across pipes', async () => {
  const r = await command(process.execPath, ['-e', 'console.error("diagnosis"); process.exitCode=4']);
  assert.throws(() => requireSuccess(r), /diagnosis/);
  const big = await command(process.execPath, ['-e', 'console.log("abc");console.error("def")'], {maxBytes: 7});
  assert.equal(big.stopped, true);
  assert.throws(() => requireSuccess(big));
});

test('git raw output preserves whitespace and NUL paths even alongside a warning', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'melo-git-output-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  await writeFile(join(dir, 'git'), '#!/bin/sh\nprintf "warning\\n" >&2\nprintf " a\\000b \\000"\n', {mode:0o700});
  const git = createGit({PATH:dir});
  assert.deepEqual(await git.changed({gitDir:dir,workspace:dir,baseSha:'a',headSha:'b'}), [' a','b ']);
});
