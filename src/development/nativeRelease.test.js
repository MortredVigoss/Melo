import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { developmentCheckpoint } from './checkpoint.js';

const worker = fileURLToPath(new URL('./release/', import.meta.url));

test('mobile release checkpoint reports partial device success without exposing host controls', () => {
  const job = { id:'dev_fixture', agentId:'main', revision:7, goal:'update', commands:[], updatedAt:'2026-01-01', status:'awaiting_merge' };
  const releases = ['completed','waiting'].map((phase,i) => ({
    phase, target:i ? 'iphone' : 'mac', revision:2, updatedAt:'2026-02-01', device:'private-udid', detail:'/private/secret',
  }));
  const row = developmentCheckpoint(job,releases);
  assert.equal(row.status,'blocked');
  assert.equal(row.needsApproval,false);
  assert.match(row.checkpoint,/Mac · 覆盖完成/);
  assert.match(row.checkpoint,/iPhone · 需要处理/);
  assert.doesNotMatch(JSON.stringify(row),/private-udid|private\/secret/);
  assert.equal(developmentCheckpoint(job,[releases[0]]).status,'done');
});

test('release acceptance rejects external links and handles iOS build number rollover', () => {
  // Only the archive parser and the build-number allocator run here, on synthetic input.
  execFileSync('python3',['-IB','-c',`
import io, sys, tarfile, tempfile
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from build import extract,next_build
assert next_build('54','54.99.99') == '55.0.0'
with tempfile.TemporaryDirectory() as tmp:
 root = Path(tmp)
 archive = root/'input.tgz'
 with tarfile.open(archive,'w:gz') as tar:
  link = tarfile.TarInfo('Melo.app/escape')
  link.type = tarfile.SYMTYPE
  link.linkname = '../../outside'
  tar.addfile(link)
 try:
  extract(archive,root)
 except ValueError:
  pass
 else:
  raise AssertionError('external symlink accepted')
`, worker]);
});
