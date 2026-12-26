import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { playwrightCliMissing } from '../testSupport/playwrightCli.js';

const run = promisify(execFile);
const fetcher = new URL('./playwrightFetcher.js', import.meta.url).href;
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'melo-output-check-')));
  const bundle = join(root, 'Melo.app'), runtime = join(bundle, 'Contents/Resources/runtime');
  await mkdir(runtime, {recursive: true});
  t.after(() => rm(root, {recursive:true, force:true}));
  const temp = join(root,'session files');
  await mkdir(temp,{mode:0o700});
  const env = { ...process.env, MELO_HOME:join(root,'home'), MELO_DESKTOP_BUNDLE:bundle, TMPDIR:temp,
    PWTEST_DAEMON_SESSION_DIR: join(root,'sessions'), PLAYWRIGHT_MCP_HEADLESS:'true',
    NO_UPDATE_NOTIFIER:'1', npm_config_offline:'true' };
  delete env.MELO_PLAYWRIGHT_CLI_PACKAGE;
  delete env.PLAYWRIGHT_MCP_OUTPUT_DIR;
  return {root, runtime, temp, env, async exercise(body) {
    const source = 'import {createPlaywrightSession} from ' + JSON.stringify(fetcher) + ';\n' + body;
    await run(process.execPath, ['--input-type=module','-e',source], {cwd:runtime, env, timeout:60000});
    assert.deepEqual(await readdir(runtime), [], 'a signed bundle may gain no files');
    assert.deepEqual((await readdir(temp)).filter(name=>name.startsWith('melo-pw-run-')), []);
  }};
}

test('the installed CLI opens, logs, navigates and reopens outside a writable app, offline',
  {skip: playwrightCliMissing(), timeout:90000}, async t => {
    const { exercise, root } = await fixture(t);
    const pdf = join(root, 'explicit output.pdf');
    await exercise(`
      import assert from 'node:assert/strict';
      const session = createPlaywrightSession({ sessionName:'melo-shared', idleCloseMs:-1 });
      assert.ok(await session.isAvailable());
      for(let i=0;i<2;i++){
        try {
          await session.navigate('about:blank', 20000);
          await session.runCli(['eval', '() => { console.warn("fixture"); document.title="verified"; }']);
          assert.match(await session.runCli(['eval','document.title']), /verified/);
          await session.runCli(['snapshot']);
          if (!i) await session.runCli(['pdf', '--filename=' + ${JSON.stringify(pdf)}]);
          await session.navigate('about:blank');
        } finally { await session.close(); }
      }
    `);
    assert.equal((await readFile(pdf)).subarray(0, 5).toString(), '%PDF-', 'explicit outputs survive session cleanup');
  });

test('two CLI sessions get distinct private roots, including failed opens and forced shutdown', {
  skip: process.platform === 'win32' && 'POSIX command fixture',
}, async t => {
  const {root,runtime,exercise,env} = await fixture(t);
  const bin = join(root, 'npx');
  await writeFile(bin, `#!/usr/bin/env node
const fs=require('node:fs');
const cmd = process.argv[process.argv.indexOf('--raw') + 1], cwd = process.cwd();
const output = process.env.PLAYWRIGHT_MCP_OUTPUT_DIR || cwd;
fs.appendFileSync(__dirname + '/calls.jsonl', JSON.stringify([cmd, cwd, output, fs.statSync(cwd).mode & 0o777]) + '\\n');
fs.writeFileSync(require('node:path').join(output,'cli.snapshot'),'test');
if (cmd === 'open' && process.argv.includes('fail')) process.exitCode = 1;
if (cmd === 'eval' && process.argv.includes('stall')) setTimeout(() => {}, 10000);
`);
  await chmod(bin, 0o755);
  env.PATH = root + delimiter + env.PATH;
  env.MELO_PLAYWRIGHT_CLI_PACKAGE = '@playwright/cli@fixture';
  env.PLAYWRIGHT_MCP_OUTPUT_DIR = runtime;
  await exercise(`
    import assert from 'node:assert/strict';
    const make = sessionName => createPlaywrightSession({ sessionName, idleCloseMs: -1 });
    const a=make('melo-search'), b=make('melo-pdf');
    assert.ok(await a.isAvailable());
    await a.navigate('about:blank');
    await b.navigate('about:blank');
    await a.runCli(['eval','title']);
    await b.runCli(['pdf','--filename=fixture.pdf']);
    await assert.rejects(b.runCli(['eval', 'stall'], 500), err => err.killed === true);
    await Promise.all([a.close(), b.close()]);
    await assert.rejects(a.navigate('fail'));
    await a.close();
    const c=make('melo-shared');
    await c.navigate('about:blank');
    process.exit(0);
  `);
  const calls = (await readFile(join(root,'calls.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  const opens = calls.filter(([cmd])=>cmd==='open');
  assert.equal(opens.length,4);
  assert.equal(new Set(opens.map(([,dir])=>dir)).size,4);
  for (const [,dir,out,mode] of calls) {
    assert.equal(mode, 0o700);
    assert.equal(dir, out);
    assert.ok(dir.startsWith(join(root,'session files','melo-pw-run-')));
  }
  assert.equal(calls.find(([cmd])=>cmd==='eval')[1], opens[0][1]);
  assert.equal(calls.find(([cmd])=>cmd==='pdf')[1], opens[1][1]);
});

test('the bundled executable respects a caller that disabled external commands', async t => {
  const {exercise, env} = await fixture(t);
  env.PATH = '';
  await exercise(`
    import assert from 'node:assert/strict';
    const session = createPlaywrightSession({sessionName: 'melo-search'});
    assert.equal(await session.isAvailable(), false);
    await assert.rejects(session.runCli(['--version']), /executable search path/);
    await session.close();
  `);
});

test('an invalid temp root cannot fall back to the application', async t => {
  const {runtime,exercise,env} = await fixture(t);
  env.TMPDIR = runtime;
  env.TEMP = runtime;
  env.TMP = runtime;
  await exercise(`
    import assert from 'node:assert/strict';
    const session = createPlaywrightSession({ sessionName:'melo-search' });
    await assert.rejects(session.runCli(['--version']), /temporary directory/);
    await session.close();
  `);
});
