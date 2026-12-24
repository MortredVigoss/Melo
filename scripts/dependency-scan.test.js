import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { perPackage, scan, summary } from './dependency-scan.js';

// Stands in for the registry: the fixture lock names the severities that its package has.
const audit = async cwd => {
  const lock = JSON.parse(await readFile(join(cwd, 'package-lock.json'), 'utf8'));
  const severities = lock.packages['node_modules/fixture']?.severities || [];
  return { auditReportVersion: 2, vulnerabilities: severities.length ? { fixture: {
    nodes: ['node_modules/fixture'],
    via: ['parent', ...severities.map(severity => ({ name: 'fixture', severity, title: `A | ${severity}\nproblem`, url: `https://example.test/${severity}` }))],
  } } : {} };
};
const options = { audit, retryDelay: 0 };

async function repository(t) {
  const root = await mkdtemp(join(tmpdir(), 'melo-dependency-scan-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init', '-q');
  const commit = async (path, severities) => {
    await mkdir(join(root, dirname(path)), { recursive: true });
    await writeFile(join(root, dirname(path), 'package.json'), '{}');
    await writeFile(join(root, path), JSON.stringify({ packages: { 'node_modules/fixture': { version: '1.0.0', severities } } }));
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-qm', 'fixture', '--allow-empty');
    return git('rev-parse', 'HEAD');
  };
  return { root, commit };
}

test('a change fails for every advisory it brings in, whatever the severity, and not for older ones', async t => {
  const { root, commit } = await repository(t);
  const base = await commit('package-lock.json', ['critical']);
  await commit('app/package-lock.json', ['low']);
  assert.deepEqual((await scan(root, base, options)).failing.map(item => [item.lockfile, item.severity]), [['app/package-lock.json', 'low']]);
  await commit('app/package-lock.json', []);
  await commit('package-lock.json', ['critical', 'moderate']);
  assert.deepEqual((await scan(root, base, options)).failing.map(item => item.severity), ['moderate']);
  await commit('package-lock.json', []);
  assert.deepEqual((await scan(root, base, options)).failing, []);
});

test('an unchanged lock file is not audited in a range', async t => {
  const { root, commit } = await repository(t);
  const base = await commit('package-lock.json', ['critical']);
  const result = await scan(root, base, { ...options, audit: () => assert.fail('audited') });
  assert.deepEqual([result.lockfiles, result.failing], [[], []]);
});

test('a full scan reports everything and fails from high upwards', async t => {
  const { root, commit } = await repository(t);
  await commit('package-lock.json', ['low', 'critical', 'moderate', 'high', 'unheard-of']);
  const result = await scan(root, '', options);
  assert.equal(result.all.length, 5);
  assert.deepEqual(result.failing.map(item => item.severity).sort(), ['critical', 'high', 'unheard-of']);
  const text = summary(result, '');
  assert.equal(text.split('\n').filter(line => line.includes('A \\| critical problem https://example.test/critical')).length, 1);
  assert.equal(perPackage(result.failing).length, 1);
});

test('a registry that does not answer never counts as clean', async t => {
  const { root, commit } = await repository(t);
  await commit('package-lock.json', []);
  let calls = 0;
  const failed = async () => { calls += 1; return { message: 'registry down', error: {} }; };
  await assert.rejects(scan(root, '', { ...options, audit: failed }), /package-lock\.json: npm audit gave no result \(registry down\)/);
  assert.equal(calls, 2);
  const flaky = async cwd => (calls += 1) === 3 ? failed() : audit(cwd);
  assert.deepEqual((await scan(root, '', { ...options, audit: flaky })).failing, []);
});
