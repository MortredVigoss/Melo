import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { commandPolicy, policyAllows } from '../safety/commandSandbox.js';

// The checkout can be in a writable temp directory or under a protected
// application folder. Check the real fixture against the unmodified policy.
export async function sandboxOutside(t, meloHome, workspacePath, prefix = '.melo-sandbox-') {
  const policy = commandPolicy({ workspacePath, meloHome });
  const root = [fileURLToPath(new URL('../../.tmp/', import.meta.url)), homedir()].find(dir =>
    policyAllows(policy, dir, 'read') && !policyAllows(policy, dir, 'write'));
  assert.ok(root, 'a read-only destination is required for this sandbox check');
  if (root !== homedir()) await mkdir(root, { recursive: true });
  const outside = await realpath(await mkdtemp(join(root, prefix)));
  t.after(() => rm(outside, { recursive: true, force: true }));
  assert.ok(policyAllows(policy, outside, 'read'));
  assert.equal(policyAllows(policy, outside, 'write'), false);
  return outside;
}
