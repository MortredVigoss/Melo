import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { childEnvironment, looksSecret, parseVariableNames, toolServerEnvironment, withheldVariablesIn } from './childEnvironment.js';
import { execFile, execFileSync, spawn } from './childProcess.js';

test('a secret is recognized by the words of its name or by a password in its address', () => {
  for (const name of ['SERVICE_API_KEY', 'SERVICE_KEY_2', 'SERVICE_ACCESS_KEY_ID', 'serviceApiKey', 'SERVICE_TOKEN', 'SERVICE_AUTHTOKEN', 'npm_config__auth',
    'SERVICE_CLIENT_SECRET', 'SERVICEPASSWORD', 'SERVICE_PASS', 'SERVICE_PWD', 'SERVICE_PAT', 'SERVICE_CREDENTIALS', 'SERVICE_COOKIE', 'SERVICE_SESSION']) {
    assert.equal(looksSecret(name, 'x'), true, name);
  }
  for (const name of ['PATH', 'HOME', 'PWD', 'OLDPWD', 'SSH_AUTH_SOCK', 'KEYBOARD_LAYOUT', 'KEYTIMEOUT', 'TOKENIZERS_PARALLELISM', 'TERM_SESSION_ID', 'AUTHOR', 'PASSTHROUGH', 'COMPASS_HOME', 'MONKEY']) {
    assert.equal(looksSecret(name, 'x'), false, name);
  }
  assert.equal(looksSecret('SERVICE_URL', 'scheme://user:word@host/db'), true);
  assert.equal(looksSecret('SERVICE_URL', 'https://host:8080/a@b'), false);
  assert.equal(looksSecret('https_proxy', 'http://user:word@host:8080'), false, 'without its proxy a child has no network');
});

test('commands lose secrets, tool servers get only basic and named variables', () => {
  const env = { PATH: '/bin', HOME: '/home', LC_ALL: 'C', npm_config_registry: 'https://registry', npm_config__authToken: 's', EDITOR: 'vi', SERVICE_TOKEN: 's', OTHER_TOKEN: 's', PLAIN_SETTING: '1' };
  const { npm_config__authToken, SERVICE_TOKEN, OTHER_TOKEN, ...rest } = env;
  assert.deepEqual(childEnvironment({ EXTRA: '1' }, { env, allow: [] }), { ...rest, EXTRA: '1' });
  assert.deepEqual(childEnvironment({}, { env, allow: ['SERVICE_TOKEN'] }), { ...rest, SERVICE_TOKEN: 's' });
  const basic = { PATH: '/bin', HOME: '/home', LC_ALL: 'C', npm_config_registry: 'https://registry' };
  assert.deepEqual(toolServerEnvironment({ env }), basic);
  assert.deepEqual(toolServerEnvironment({ env, inherit: ['SERVICE_TOKEN'], declared: { OWN: 'v', PATH: '/own' } }), { ...basic, SERVICE_TOKEN: 's', OWN: 'v', PATH: '/own' });
});

test('names are read from text or a list, and anything that is not a name is reported', () => {
  assert.deepEqual(parseVariableNames(' A_KEY, B_KEY，A_KEY\nC '), { names: ['A_KEY', 'B_KEY', 'C'], invalid: [] });
  assert.deepEqual(parseVariableNames(['A_KEY=value', '', null]), { names: [], invalid: ['A_KEY=value'] });
});

test('a complaint is matched to withheld names as whole words', () => {
  const env = { SERVICE_TOKEN: 's', SERVICE: 's', GIVEN_TOKEN: 's', EDITOR: 'vi' }, given = { GIVEN_TOKEN: 's' };
  assert.deepEqual(withheldVariablesIn('SERVICE_TOKEN and GIVEN_TOKEN are required by this SERVICE, see EDITOR', given, env), ['SERVICE_TOKEN']);
  assert.deepEqual(withheldVariablesIn('MY_SERVICE_TOKEN_NAME', given, env), []);
});

test('every way to start a process leaves secrets out, and the saved names let one through', async t => {
  const home = mkdtempSync(join(tmpdir(), 'melo-child-env-'));
  const before = { MELO_HOME: process.env.MELO_HOME };
  t.after(() => {
    delete process.env.CHILD_TEST_SECRET; delete process.env.CHILD_TEST_PLAIN;
    if (before.MELO_HOME === undefined) delete process.env.MELO_HOME; else process.env.MELO_HOME = before.MELO_HOME;
    rmSync(home, { recursive: true, force: true });
  });
  Object.assign(process.env, { MELO_HOME: home, CHILD_TEST_SECRET: 'fake', CHILD_TEST_PLAIN: 'plain' });
  const args = ['-e', 'process.stdout.write(`${process.env.CHILD_TEST_SECRET}/${process.env.CHILD_TEST_PLAIN}/${Boolean(process.env.PATH)}`)'];
  const results = async () => [
    execFileSync(process.execPath, args, { encoding: 'utf8' }),
    (await promisify(execFile)(process.execPath, args)).stdout,
    (await promisify(execFile)(process.execPath, args, { timeout: 10_000 })).stdout,
    await new Promise((accept, reject) => execFile(process.execPath, args, (error, stdout) => error ? reject(error) : accept(stdout))),
    await new Promise((accept, reject) => {
      let out = '';
      const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'ignore'] }).once('error', reject).once('close', () => accept(out));
      child.stdout.on('data', chunk => { out += chunk; });
    }),
  ];
  assert.deepEqual([...new Set(await results())], ['undefined/plain/true']);
  writeFileSync(join(home, 'config.json'), JSON.stringify({ childEnvironmentAllow: ['CHILD_TEST_SECRET'] }));
  assert.deepEqual([...new Set(await results())], ['fake/plain/true']);
  assert.equal(execFileSync(process.execPath, args, { encoding: 'utf8', env: { PATH: '/bin' } }), 'undefined/undefined/true', 'an explicit environment is used as it is');
});

test('a command that talks about a withheld variable is told why it has none', async t => {
  const { bashTool } = await import('../tools/builtins/bashTool.js');
  const { resolveFileSafety } = await import('../safety/fileSafetyGate.js');
  const workspacePath = mkdtempSync(join(tmpdir(), 'melo-child-note-'));
  process.env.CHILD_TEST_SECRET = 'fake';
  t.after(() => { delete process.env.CHILD_TEST_SECRET; rmSync(workspacePath, { recursive: true, force: true }); });
  const run = command => bashTool.run({ command }, { workspacePath, chatId: 'child-note', sseEmitter: (event, { requestId }) => { queueMicrotask(() => resolveFileSafety(requestId, 'once')); } });
  assert.match((await run('echo "[$CHILD_TEST_SECRET]"')).output, /\[\][\s\S]*did not get: CHILD_TEST_SECRET\./);
  assert.doesNotMatch((await run('echo plain')).output, /did not get/);
});
