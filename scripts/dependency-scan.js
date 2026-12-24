import { execFile, execFileSync } from 'node:child_process';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// Checks every committed npm lock file against the published advisories. Nothing
// is installed and no package script runs: npm only reads the two manifest files.
// With --base, only advisories that the range brings in fail, so a problem already
// present does not block unrelated work. Without it, the whole tree is judged.
const REGISTRY = 'https://registry.npmjs.org/';
const LEVELS = ['info', 'low', 'moderate', 'high', 'critical'];
const FULL_SCAN_LEVEL = 'high';
const RETRY_DELAY_MS = 5_000;

const atLeast = (severity, level) => {
  // A severity this script does not know is treated as serious.
  const rank = LEVELS.indexOf(severity);
  return rank < 0 || rank >= LEVELS.indexOf(level);
};

export function advisories(report, lockfile, lock) {
  if (!report?.auditReportVersion || !report.vulnerabilities) {
    const reason = report?.message || report?.error?.summary || 'no audit report';
    throw new Error(`${lockfile}: npm audit gave no result (${reason})`);
  }
  const found = new Map();
  for (const item of Object.values(report.vulnerabilities)) {
    // A string entry only repeats an advisory reported on another package.
    for (const via of item.via.filter(entry => typeof entry === 'object')) {
      found.set(`${lockfile}|${via.name}|${via.url}`, {
        lockfile, name: via.name, severity: via.severity, title: via.title, url: via.url,
        versions: [...new Set(item.nodes.map(node => lock.packages?.[node]?.version).filter(Boolean))].sort(),
      });
    }
  }
  return found;
}

export function introduced(before, after) {
  return [...after].filter(([key]) => !before.has(key)).map(([, advisory]) => advisory);
}

function runAudit(cwd) {
  return new Promise((done, fail) => {
    execFile('npm', ['audit', '--package-lock-only', '--json', `--registry=${REGISTRY}`],
      { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => {
        // npm exits non-zero both for findings and for failures; the report tells them apart.
        try { done(JSON.parse(stdout)); } catch { fail(error || new Error('npm audit printed no JSON')); }
      });
  });
}

// The audit runs on a copy, so a repository .npmrc or an installed tree cannot change it.
export async function auditLock({ lockfile, manifest, lock }, { audit = runAudit, retryDelay = RETRY_DELAY_MS } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'melo-dependency-scan-'));
  try {
    await writeFile(join(cwd, 'package.json'), manifest);
    await writeFile(join(cwd, 'package-lock.json'), lock);
    const read = async () => advisories(await audit(cwd), lockfile, JSON.parse(lock));
    try { return await read(); } catch {
      // One retry covers a registry hiccup. A second failure must turn the check red.
      await new Promise(wake => setTimeout(wake, retryDelay));
      return await read();
    }
  } finally { await rm(cwd, { recursive: true, force: true }); }
}

export async function scan(root, base, options) {
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const list = revision => git(['ls-tree', '-r', '--name-only', '-z', revision]).split('\0')
    .filter(path => path === 'package-lock.json' || path.endsWith('/package-lock.json'));
  const files = (revision, lockfile) => ({
    lockfile,
    manifest: git(['show', `${revision}:${join(dirname(lockfile), 'package.json')}`]),
    lock: git(['show', `${revision}:${lockfile}`]),
  });
  const lockfiles = list('HEAD');
  if (!lockfiles.length) throw new Error('No package-lock.json is committed');
  if (!base) {
    const results = await Promise.all(lockfiles.map(path => auditLock(files('HEAD', path), options)));
    const all = results.flatMap(result => [...result.values()]);
    return { lockfiles, all, failing: all.filter(item => atLeast(item.severity, FULL_SCAN_LEVEL)) };
  }
  const start = git(['merge-base', base, 'HEAD']).trim();
  const known = new Set(list(start));
  const pairs = lockfiles.map(path => ({ after: files('HEAD', path), before: known.has(path) ? files(start, path) : null }))
    .filter(({ before, after }) => before?.lock !== after.lock || before.manifest !== after.manifest);
  const results = await Promise.all(pairs.map(async ({ before, after }) => {
    const [old, current] = await Promise.all([before ? auditLock(before, options) : new Map(), auditLock(after, options)]);
    return introduced(old, current);
  }));
  const failing = results.flat();
  return { lockfiles: pairs.map(pair => pair.after.lockfile), all: failing, failing };
}

const bySeverity = (a, b) => LEVELS.indexOf(b.severity) - LEVELS.indexOf(a.severity) || a.name.localeCompare(b.name);
// One line per package: GitHub shows only the first ten errors of a step.
export function perPackage(items) {
  const groups = Map.groupBy([...items].sort(bySeverity), item => `${item.lockfile}|${item.name}`);
  return [...groups.values()].map(([first, ...rest]) => `${first.severity}: ${first.name} ${first.versions.join(', ')} in ${first.lockfile}: ${first.title} ${first.url}${rest.length ? ` (and ${rest.length} more)` : ''}`);
}

export function summary({ lockfiles, all, failing }, base) {
  const scope = base ? 'New advisories in this change' : `All advisories (${FULL_SCAN_LEVEL} and above fail)`;
  // Titles come from the advisory database and must not break the table.
  const cell = text => String(text).replace(/[\r\n]+/g, ' ').replace(/[\\|<>[\]`]/g, '\\$&');
  return [`## Dependency scan`, '', `${scope}: ${all.length}, failing: ${failing.length}.`,
    `Lock files checked: ${lockfiles.join(', ') || 'none changed'}.`, '',
    ...(all.length ? ['| Severity | Package | Installed | Lock file | Advisory |', '| --- | --- | --- | --- | --- |',
      ...[...all].sort(bySeverity).map(item => `| ${cell(item.severity)} | ${cell(item.name)} | ${cell(item.versions.join(', '))} | ${cell(item.lockfile)} | ${cell(item.title)} ${item.url} |`)] : []),
    ''].join('\n');
}

async function main() {
  const { values } = parseArgs({ options: { base: { type: 'string' } } });
  // An empty or all-zero base (manual run, new branch) means there is nothing to compare with.
  const base = /^0*$/.test(values.base || '') ? '' : values.base;
  const result = await scan(process.cwd(), base);
  const text = summary(result, base);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, text);
  const prefix = process.env.GITHUB_ACTIONS ? '::error::' : 'FAIL ';
  const escape = line => line.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  for (const line of perPackage(result.failing)) console.log(prefix + escape(line));
  for (const line of perPackage(result.all.filter(item => !result.failing.includes(item)))) console.log(escape(line));
  console.log(text.split('\n').slice(2, 4).join('\n'));
  if (result.failing.length) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 2; });
}
