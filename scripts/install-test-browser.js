// Puts a browser for the browser tests on a Linux machine that has no Chrome,
// such as the cloud computer an AI works on:
//   node scripts/install-test-browser.js
//
// Playwright's own download host is closed to those machines, the npm registry
// is not. @sparticuz/chromium is a headless Chromium packed for servers (MIT;
// Chromium itself is BSD). Only its archives are used: none of its code runs,
// and its version and checksum are pinned below. It is a development tool that
// goes to a per-user cache, never to package.json, the lock file or the app.
//
// It is Chromium's headless shell: no built-in PDF viewer, graphics rendered in
// software, and a major version that may lag the Chrome for Testing CI uses.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createBrotliDecompress } from 'node:zlib';
import { findTestBrowser, installedTestBrowser, TEST_BROWSER_VERSION } from '../src/testSupport/testChrome.js';

const run = promisify(execFile);
const PACKAGE = `@sparticuz/chromium@${TEST_BROWSER_VERSION}`;
// `npm view @sparticuz/chromium@<version> dist.integrity`; change it together with TEST_BROWSER_VERSION.
const INTEGRITY = 'sha512-Dke+49EVhHZTFiaNV65V7+U0WCQMvQp1cDSs14zy5lSPu5hQgkv0Z13L9JOCfTKMGImHEhN9R/BlOugLE+G5Vw==';

async function downloadPackage(directory) {
  await run('npm', ['pack', PACKAGE, '--ignore-scripts', '--silent', '--pack-destination', directory], { cwd: directory });
  return join(directory, (await readdir(directory)).find(name => name.endsWith('.tgz')));
}

async function sha512(path) {
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return `sha512-${hash.digest('base64')}`;
}

const unpackBrotli = (from, to) => pipeline(createReadStream(from), createBrotliDecompress(), createWriteStream(to));

async function unpackTarBrotli(from, directory) {
  await mkdir(directory, { recursive: true });
  const tar = spawn('tar', ['-x', '-f', '-', '-C', directory], { stdio: ['pipe', 'ignore', 'inherit'] });
  const finished = new Promise((accept, reject) => {
    tar.once('error', reject);
    tar.once('close', code => code ? reject(new Error(`tar failed (${code}) on ${from}`)) : accept());
  });
  await Promise.all([pipeline(createReadStream(from), createBrotliDecompress(), tar.stdin), finished]);
}

const shellQuote = value => `'${String(value).replace(/'/g, `'\\''`)}'`;
const versionOf = async path => (await run(path, ['--version'], { timeout: 30_000 })).stdout.trim();

/** Installs the browser at `target` (…/<version>/chrome) and returns what it says its version is. */
export async function installTestBrowser({ target = installedTestBrowser(), download = downloadPackage, integrity = INTEGRITY } = {}) {
  const final = dirname(target), cache = dirname(final);
  await mkdir(cache, { recursive: true });
  // Everything is prepared beside the final directory and renamed into place, so
  // a stopped install never looks like a finished one.
  const work = await mkdtemp(join(cache, 'installing-'));
  try {
    const archive = await download(work);
    const actual = await sha512(archive);
    if (actual !== integrity) throw new Error(`${PACKAGE} does not match its pinned checksum (${actual}). Nothing was installed.`);
    await run('tar', ['-x', '-z', '-f', archive, '-C', work]);
    const packed = join(work, 'package/bin'), ready = join(work, 'ready');
    await mkdir(ready);
    await Promise.all([
      unpackBrotli(join(packed, 'chromium.br'), join(ready, 'chromium')),
      unpackTarBrotli(join(packed, 'swiftshader.tar.br'), ready),
      // NSS and expat, which a bare container may not have.
      unpackTarBrotli(join(packed, 'al2023.tar.br'), ready),
      copyFile(join(work, 'package/LICENSE'), join(ready, 'LICENSE')),
    ]);
    await writeFile(join(ready, 'chrome'), `#!/bin/sh\nLD_LIBRARY_PATH=${shellQuote(join(final, 'lib'))} exec ${shellQuote(join(final, 'chromium'))} "$@"\n`);
    await Promise.all(['chromium', 'chrome'].map(name => chmod(join(ready, name), 0o755)));
    // Two installs at the same time end with the same files; the later one replaces the earlier.
    await rm(final, { recursive: true, force: true });
    await rename(ready, final);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  return versionOf(target);
}

async function main() {
  const target = installedTestBrowser(), found = findTestBrowser();
  if (found && (found !== target || await versionOf(target).catch(() => null))) {
    console.log(`浏览器测试会使用 ${found}，不用再装`);
    return;
  }
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    throw new Error(`这个脚本只支持 x64 的 Linux。${process.platform === 'darwin' ? '在 Mac 上请安装 Google Chrome。' : '请安装 Chrome 或 Chromium，再把路径写进 MELO_TEST_CHROME。'}`);
  }
  console.log(`从 npm 下载 ${PACKAGE}（约 76 MB，解开后约 230 MB）…`);
  const started = Date.now(), version = await installTestBrowser();
  console.log(`已装好 ${version}，用时 ${Math.round((Date.now() - started) / 1000)} 秒：${target}`);
  console.log('浏览器测试会自动用它。不要了就删除这个目录。');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
