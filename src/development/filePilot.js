// This acceptance program lives in the controller, outside candidate worktrees.
export const filePilot = Object.freeze({
  goal: 'Improve candidate_write and candidate_edit so writing exactly the existing bytes preserves the original inode and modification time. Keep the whole-file hash check, including on no-ops. Preserve permissions and existing behavior for real changes.',
  nextGoal: 'Make candidate_edit usable when an editor sends a multiline LF block for a uniformly CRLF file. Preserve CRLF in the replacement and surrounding file. Keep exact-match priority, uniqueness, stale-hash rejection and no-op behavior. Do not normalize a mixed-ending file silently.',
  acceptance: String.raw`(async () => {
    const assert = require('node:assert/strict'), fs = require('node:fs/promises'), os = require('node:os'), path = require('node:path');
    const { candidateFileOperation: op } = await import('./src/development/candidateFiles.js');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'melo-accept-')), name = 'sample.txt', file = path.join(dir, name);
    const read = () => op(dir, 'read', { path: name });
    const edit = (before, after, expectedHash) => op(dir, 'edit', { path: name, expectedHash, before, after });
    try {
      const source = 'alpha\r\n二\r\ngamma\r\n';
      await fs.writeFile(file, source, { mode: 0o755 });
      const first = await read(), original = await fs.stat(file, { bigint: true });
      await op(dir, 'write', { path: name, expectedHash: first.hash, content: source });
      await edit('alpha', 'alpha', first.hash);
      const unchanged = await fs.stat(file, { bigint: true });
      assert.equal(unchanged.ino, original.ino); assert.equal(unchanged.mtimeNs, original.mtimeNs);
      await assert.rejects(edit('alpha', 'alpha', 'missing'));
      await edit('alpha\n二', 'a\nb', first.hash);
      assert.equal((await read()).content, 'a\r\nb\r\ngamma\r\n');
      assert.equal((await fs.stat(file)).mode & 0o111, 0o111);
      await fs.writeFile(file, 'x\r\ny\r\nx\r\ny\r\n');
      await assert.rejects(edit('x\ny', 'z', (await read()).hash));
      await fs.writeFile(file, 'x\r\ny\r\nz\n');
      await assert.rejects(edit('x\ny', 'z', (await read()).hash));
      assert.equal((await read()).content, 'x\r\ny\r\nz\n');
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  })().catch(error => { console.error(error); process.exitCode = 1; });`,
});
