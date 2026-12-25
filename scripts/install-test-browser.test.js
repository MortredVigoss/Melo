import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync } from 'node:zlib';
import { findTestBrowser, installedTestBrowser, testBrowserCache } from '../src/testSupport/testChrome.js';
import { installTestBrowser } from './install-test-browser.js';

// The package's layout with a shell script for the browser: it prints its
// arguments and the library beside it that only its LD_LIBRARY_PATH leads to.
async function fakePackage(root) {
  const bin = join(root, 'package/bin'), files = join(root, 'files');
  await mkdir(bin, { recursive: true }); await mkdir(join(files, 'lib'), { recursive: true });
  await writeFile(join(files, 'lib/libexample.so'), 'bundled library'); await writeFile(join(files, 'libEGL.so'), 'graphics');
  const tar = path => brotliCompressSync(execFileSync('tar', ['-c', '-f', '-', '-C', files, path]));
  await writeFile(join(bin, 'chromium.br'), brotliCompressSync(Buffer.from('#!/bin/sh\necho "Chromium $1 $(cat "$LD_LIBRARY_PATH/libexample.so")"\n')));
  await writeFile(join(bin, 'al2023.tar.br'), tar('lib/libexample.so'));
  await writeFile(join(bin, 'swiftshader.tar.br'), tar('libEGL.so'));
  await writeFile(join(root, 'package/LICENSE'), 'MIT');
  const archive = join(root, 'package.tgz');
  execFileSync('tar', ['-c', '-z', '-f', archive, '-C', root, 'package']);
  return { download: async directory => { const copy = join(directory, 'package.tgz'); await copyFile(archive, copy); return copy; },
    integrity: `sha512-${createHash('sha512').update(await readFile(archive)).digest('base64')}` };
}

test('the installed browser starts with its own libraries, and the browser tests find it', { skip: process.platform === 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), "melo's test browser ")); t.after(() => rm(root, { recursive: true, force: true }));
  const env = { XDG_CACHE_HOME: join(root, 'cache') }, cache = testBrowserCache(env), target = installedTestBrowser(cache);
  // `platform` without an installed Chrome, so the machine that runs this test does not matter.
  const find = () => findTestBrowser({ env, platform: 'none' });
  const source = await fakePackage(root);

  await assert.rejects(installTestBrowser({ ...source, target, integrity: 'sha512-other' }), /pinned checksum/);
  assert.equal(find(), null);
  assert.deepEqual(await readdir(cache), [], 'a refused download leaves nothing behind');

  assert.equal(await installTestBrowser({ ...source, target }), 'Chromium --version bundled library');
  assert.equal(find(), target);
  assert.ok(existsSync(join(cache, target.slice(cache.length + 1).split('/')[0], 'libEGL.so')), 'the graphics libraries lie beside the browser');

  // Installing over a damaged copy repairs it.
  await rm(join(target, '../chromium'));
  assert.equal(await installTestBrowser({ ...source, target }), 'Chromium --version bundled library');
  assert.equal((await readdir(cache)).length, 1);
});
