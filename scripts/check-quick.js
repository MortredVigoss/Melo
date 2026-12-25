// Second-long repository checks that `npm test -- --files …` runs before any
// test: the audit inventory must not grow, and every generated file must match
// its source. Each failure names the command or the change that fixes it.
import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { latestBaseline } from './ci-audit-inventory.mjs';

// Script and the command that refreshes its output. check-quick.test.js fails when
// architecture/module-annotations.json registers a generator that is missing here.
export const GENERATORS = Object.freeze([
  ['scripts/generate-module-map.js', 'npm run generate:module-map'],
  ['scripts/generate-sync-contract.js', 'npm run generate:sync-contract'],
  ['scripts/generate-agent-loop-contract.js', 'npm run generate:agent-loop-contract'],
  ['scripts/build-agent-core.mjs', 'npm run build:agent-core'],
  ['scripts/generate-interface-languages.js', 'node scripts/generate-interface-languages.js'],
  ['scripts/build-interface-languages.js', 'node scripts/build-interface-languages.js'],
  ['scripts/generate-settings-catalog.js', 'npm run generate:settings-catalog'],
  ['scripts/generate-visual-tokens.js', 'node scripts/generate-visual-tokens.js'],
]);

const AUDIT_FIX = '按每行后面的说明改代码。不要用新的清单抬高基线，合并检查还会和目标分支的基线比较';

export async function quickChecks(root = process.cwd()) {
  const baseline = latestBaseline((await readdir(resolve(root, 'docs/audit'))).map(name => `docs/audit/${name}`));
  return [
    { name: '审计清单', args: ['scripts/audit-inventory.mjs', '--baseline', baseline, '--check', '--json-only', '--out', '.tmp/audit'], fix: AUDIT_FIX },
    ...GENERATORS.map(([script, command]) => ({ name: `生成文件 ${script}`, args: [script, '--check'], fix: `运行 ${command}，再提交更新后的文件` })),
  ];
}

// The checks only read the repository, so they run side by side.
export async function runQuickChecks(checks, root = process.cwd()) {
  const env = { ...process.env };
  return (await Promise.all(checks.map(check => new Promise(done => {
    execFile(process.execPath, check.args, { cwd: root, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => done({ ...check, ok: !error, output: `${stdout}${stderr}` }));
  })))).filter(result => !result.ok);
}

// The lines that say what is wrong: audit findings, else the thrown message without its stack.
export function failureLines(output) {
  const lines = output.split('\n').map(line => line.trimEnd()).filter(Boolean);
  const found = lines.filter(line => line.startsWith('new '));
  if (found.length) return found;
  const start = lines.findIndex(line => /^\w*Error\b/.test(line));
  if (start < 0) return lines.slice(-5);
  const end = lines.findIndex((line, index) => index > start && /^\s+at /.test(line));
  return lines.slice(start, end < 0 ? undefined : end);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const checks = await quickChecks();
  const failed = await runQuickChecks(checks);
  for (const { name, output, fix } of failed) {
    console.error([`✗ ${name}`, ...failureLines(output).map(line => `  ${line}`), `  修复：${fix}`].join('\n'));
  }
  if (failed.length) process.exitCode = 1;
  else console.log(`快查通过：${checks.length} 项`);
}
