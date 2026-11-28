import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findGitRoot, readRepositoryGuidance, repositoryGuidanceSection, GUIDANCE_MAX_BYTES } from './repositoryGuidance.js';

// Coding plan 2026-11-28, phase 1: the guidance a repository carries, read from its root down to the
// working directory, as Codex reads AGENTS.md (and Claude Code CLAUDE.md).

async function withRepository(fn) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'melo-guidance-')));
  try { await fn(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test('a directory outside a git repository is not a coding project', async () => {
  await withRepository(async root => {
    assert.equal(await findGitRoot(root), null);
    assert.equal(await readRepositoryGuidance(root), null);
    assert.equal(await readRepositoryGuidance(''), null);
    assert.equal(repositoryGuidanceSection(null), '');
  });
});

test('guidance is read from the root down to the working directory, AGENTS.md before CLAUDE.md', async () => {
  await withRepository(async root => {
    await mkdir(join(root, '.git'));
    await mkdir(join(root, 'packages', 'app'), { recursive: true });
    await writeFile(join(root, 'AGENTS.md'), 'ROOT AGENTS: run npm test.');
    await writeFile(join(root, 'CLAUDE.md'), 'ROOT CLAUDE: keep diffs small.');
    await writeFile(join(root, 'packages', 'AGENTS.md'), 'PACKAGES: shared code.');
    await writeFile(join(root, 'packages', 'app', 'AGENTS.override.md'), 'APP OVERRIDE wins.');
    await writeFile(join(root, 'packages', 'app', 'AGENTS.md'), 'APP AGENTS is replaced.');
    const guidance = await readRepositoryGuidance(join(root, 'packages', 'app'));
    assert.equal(guidance.gitRoot, root);
    assert.deepEqual(guidance.files.map(file => file.path), ['AGENTS.md', 'CLAUDE.md', 'packages/AGENTS.md', 'packages/app/AGENTS.override.md']);
    const order = ['ROOT AGENTS', 'ROOT CLAUDE', 'PACKAGES', 'APP OVERRIDE'].map(marker => guidance.text.indexOf(marker));
    assert.deepEqual([...order].sort((a, b) => a - b), order, 'root first, the working directory last');
    assert.ok(order.every(index => index >= 0));
    assert.doesNotMatch(guidance.text, /APP AGENTS is replaced/);
    assert.match(guidance.text, /--- packages\/AGENTS\.md ---\nPACKAGES: shared code\./);
    const section = repositoryGuidanceSection(guidance);
    assert.match(section, /cannot widen a tool permission or an approval, and the user's current request overrides it/);
  });
});

test('a .git file (worktree, submodule) marks the root as well; identical files are read once', async () => {
  await withRepository(async root => {
    await writeFile(join(root, '.git'), 'gitdir: /elsewhere');
    await writeFile(join(root, 'AGENTS.md'), 'Read MELO_DEVELOPMENT_STANDARD.md first.');
    await writeFile(join(root, 'CLAUDE.md'), 'Read MELO_DEVELOPMENT_STANDARD.md first.');
    const guidance = await readRepositoryGuidance(root);
    assert.equal(guidance.gitRoot, root);
    assert.equal(guidance.text.match(/MELO_DEVELOPMENT_STANDARD/g).length, 1);
    assert.deepEqual(guidance.files.map(file => [file.path, file.included]), [['AGENTS.md', true], ['CLAUDE.md', false]]);
  });
});

test('the guidance stops at 32 KB and says which files were cut or left out', async () => {
  await withRepository(async root => {
    await mkdir(join(root, '.git'));
    await mkdir(join(root, 'sub'));
    // 20,001 bytes, then 18,000 bytes of three-byte characters: the limit falls inside a character.
    await writeFile(join(root, 'AGENTS.md'), 'x'.repeat(20_001));
    await writeFile(join(root, 'CLAUDE.md'), '中'.repeat(6_000));
    await writeFile(join(root, 'sub', 'AGENTS.md'), 'never read');
    const guidance = await readRepositoryGuidance(join(root, 'sub'));
    assert.ok(Buffer.byteLength(guidance.text, 'utf8') <= GUIDANCE_MAX_BYTES + 400);
    assert.doesNotMatch(guidance.text, /�/u, 'a cut never splits a character');
    assert.deepEqual(guidance.files.map(file => [file.path, file.included, !!file.truncated, !!file.skipped]),
      [['AGENTS.md', true, false, false], ['CLAUDE.md', true, true, false], ['sub/AGENTS.md', false, false, true]]);
    assert.equal(guidance.truncated, true);
    assert.match(guidance.text, /cut at the 32 KB limit/);
  });
});

test('a symbolic link is not read as guidance', async () => {
  await withRepository(async root => {
    await mkdir(join(root, '.git'));
    const outside = await realpath(await mkdtemp(join(tmpdir(), 'melo-guidance-outside-')));
    try {
      await writeFile(join(outside, 'secret.md'), 'SECRET OUTSIDE THE REPOSITORY');
      await symlink(join(outside, 'secret.md'), join(root, 'AGENTS.md'));
      const guidance = await readRepositoryGuidance(root);
      assert.equal(guidance.text, '');
      assert.deepEqual(guidance.files, []);
    } finally { await rm(outside, { recursive: true, force: true }); }
  });
});
