import test from 'node:test';
import assert from 'node:assert/strict';
import { runSteps } from '../check-installed-app.js';
import { isolatedEnvironment } from './shell.js';
import { CheckError } from './steps.js';

test('the checked Melo gets the temporary data folder and port, and nothing else of the user\'s shell', () => {
  const env = isolatedEnvironment({ home: '/temporary/home', port: 23456, env: {
    PATH: '/usr/bin', HOME: '/Users/someone', MELO_HOME: '/Users/someone/data', MELO_DESKTOP_PORT: '43127', SOME_API_KEY: 'secret', OPENAI_BASE_URL: 'https://provider.invalid', NODE_OPTIONS: '--inspect',
  } });
  assert.equal(env.MELO_HOME, '/temporary/home');
  assert.equal(env.MELO_DESKTOP_PORT, '23456');
  assert.equal(env.CODEX_HOME, '/temporary/home/codex');
  assert.equal(env.PATH, '/usr/bin');
  for (const name of ['SOME_API_KEY', 'OPENAI_BASE_URL', 'NODE_OPTIONS']) assert.equal(name in env, false, name);
});

test('after a failed step the rest is named as not checked', async () => {
  const lines = [], causes = [], ran = [];
  const step = (title, error) => ({ title, run: async () => { ran.push(title); if (error) throw error; } });
  const passed = await runSteps([step('one'), step('two', new CheckError('why')), step('three')], { report: line => lines.push(line), failed: async error => { causes.push(error.message); } });
  assert.equal(passed, false);
  assert.deepEqual(ran, ['one', 'two']);
  assert.deepEqual(lines, ['✓ one', '✗ two\n  why', '－ 没测到：three']);
  assert.deepEqual(causes, ['why']);
  assert.equal(await runSteps([step('one')], { report: () => {} }), true);
});

test('a standalone release must still have a valid resource seal after it runs', async () => {
  const { verifyBundle } = await import('../check-installed-app.js');
  const seen = [];
  const check = (file, args) => seen.push([file, ...args]);
  verifyBundle('fixture.app', '', check);
  assert.equal(seen.length, 0, 'the source-linked development shell has no standalone release');
  verifyBundle('fixture.app', 'revision', check);
  assert.deepEqual(seen, [['/usr/bin/codesign', '--verify', '--deep', '--strict', 'fixture.app']]);
  assert.throws(() => verifyBundle('fixture.app', 'revision', () => { throw Error('private-output'); }),
    e => e instanceof CheckError && !e.message.includes('private-output'));
});
