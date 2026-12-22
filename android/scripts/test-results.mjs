import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const entities = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
const decode = text => text.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (whole, decimal, hex, name) =>
  decimal ? String.fromCodePoint(Number(decimal)) : hex ? String.fromCodePoint(parseInt(hex, 16)) : entities[name] ?? whole);
const attribute = (tag, name) => decode(new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] ?? '');
export const testId = test => `${test.className.split('.').at(-1)}.${test.name}`;

// The JUnit XML that Gradle writes for a connected run; its console output only
// says that something failed, never which test.
export function parseResults(xml) {
  return [...xml.matchAll(/<testcase\b((?:[^>"]|"[^"]*")*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)].map(([, tag, body = '']) => {
    const failure = /<(?:failure|error)\b((?:[^>"]|"[^"]*")*?)(?:\/>|>([\s\S]*?)<\/(?:failure|error)>)/.exec(body);
    const detail = failure ? (decode(failure[2] ?? '').replace(/^<!\[CDATA\[|\]\]>$/g, '').trim() || attribute(failure[1], 'message')) : '';
    // Gradle records an unmet assumption, which is how an opt-in test skips itself, as a failure element.
    const skipped = /<skipped\b/.test(body) || /^(?:[\w.]*\.)?AssumptionViolatedException\b/.test(detail);
    return { className: attribute(tag, 'classname'), name: attribute(tag, 'name'), seconds: Number(attribute(tag, 'time')) || 0,
      status: skipped ? 'skipped' : failure ? 'failed' : 'passed', detail };
  });
}

export async function readResults(directory) {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const reports = entries.filter(entry => entry.isFile() && /^TEST-.*\.xml$/.test(entry.name));
  return (await Promise.all(reports.map(entry => readFile(join(entry.parentPath, entry.name), 'utf8')))).flatMap(parseResults);
}

// What the sources declare, so a run that stops half way or skips a core flow
// cannot pass for a complete one.
export function declaredTests(source) {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const className = /^(?:\w+\s+)*class\s+(\w+)/m.exec(code)?.[1];
  return [...code.matchAll(/((?:@[\w.:]+(?:\([^)]*\))?\s+)+)(?:\w+\s+)*?fun\s+(?:`([^`]+)`|(\w+))/g)]
    .filter(([, annotations]) => /@Test\b/.test(annotations))
    .map(([, annotations, quoted, plain]) => ({ className, name: quoted ?? plain, core: /@CoreFlow\b/.test(annotations) }));
}

export async function readDeclaredTests(directory) {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  const sources = entries.filter(entry => entry.isFile() && entry.name.endsWith('.kt'));
  return (await Promise.all(sources.map(entry => readFile(join(entry.parentPath, entry.name), 'utf8')))).flatMap(declaredTests);
}

export function reviewRun(results, declared, { core = false } = {}) {
  const ran = new Map(results.map(test => [testId(test), test]));
  const expected = core ? declared.filter(test => test.core) : declared;
  const failed = results.filter(test => test.status === 'failed');
  const missing = expected.filter(test => !ran.has(testId(test))).map(testId);
  // Opt-in tests skip themselves in a full run. A core flow never may.
  const skippedCore = core ? expected.filter(test => ran.get(testId(test))?.status === 'skipped').map(testId) : [];
  const count = status => results.filter(test => test.status === status).length;
  return { passed: count('passed'), skipped: count('skipped'), failed, missing, skippedCore,
    complete: expected.length > 0 && !failed.length && !missing.length && !skippedCore.length };
}

const appFrame = /^\s*at com\.melo\.android\./;
export function failureSummary(detail) {
  const lines = detail.split(/\r?\n/).filter(line => line.trim());
  const message = lines.slice(0, Math.max(1, lines.findIndex(line => /^\s*at /.test(line)))).slice(0, 6);
  return [...message, ...lines.filter(line => appFrame.test(line)).slice(0, 4)].map(line => line.trim().slice(0, 500));
}

// Why the app process went away, from a log recorded while the tests ran.
export function crashLines(log, limit = 60) {
  const lines = log.split(/\r?\n/), found = [];
  const pids = new Set(lines.filter(line => /AndroidRuntime: (?:FATAL EXCEPTION|Process: com\.melo\.android)|libc\s*: Fatal signal/.test(line)).map(line => line.trim().split(/\s+/)[2]));
  for (const line of lines) {
    const pid = line.trim().split(/\s+/)[2];
    if ((pids.has(pid) && /\sE AndroidRuntime:|\sF libc\s*:/.test(line)) || /\sF DEBUG\s*:/.test(line)
      || /ANR in com\.melo\.android|lowmemorykiller: Kill 'com\.melo\.android|Killing \d+:com\.melo\.android(?!.*(?:finished inst|start instr|deletePackage|pkg removed))|Process com\.melo\.android \(pid \d+\) has died/.test(line)) found.push(line.slice(0, 400));
  }
  return found.slice(-limit);
}

const command = text => text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const property = text => command(text).replace(/:/g, '%3A').replace(/,/g, '%2C');
export function runReport(review, results, { title, github = false, crash = [] }) {
  const lines = [`${title}: ${review.passed} passed, ${review.failed.length} failed, ${review.skipped} skipped${review.missing.length ? `, ${review.missing.length} never ran` : ''}`];
  const annotate = (name, text) => { if (github) lines.push(`::error title=${property(name)}::${command(text)}`); };
  for (const test of review.failed) {
    const summary = failureSummary(test.detail);
    lines.push(`FAILED ${testId(test)} (${test.seconds.toFixed(1)}s)`, ...summary.map(line => `    ${line}`));
    annotate(testId(test), summary.join('\n'));
  }
  if (review.missing.length) {
    const text = results.length ? 'The run ended before these tests reported a result' : 'No test reported a result; the build, install or launch failed first';
    lines.push(`${text}:`, ...review.missing.slice(0, 12).map(id => `    ${id}`), ...(review.missing.length > 12 ? [`    and ${review.missing.length - 12} more`] : []));
    annotate(`${review.missing.length} Android tests never ran`, text);
  }
  for (const id of review.skippedCore) { lines.push(`SKIPPED core flow ${id}`); annotate(id, 'A core flow was skipped, so it proved nothing'); }
  if (crash.length) lines.push('App process log around the failure:', ...crash.map(line => `    ${line}`));
  const slowest = [...results].sort((a, b) => b.seconds - a.seconds);
  if (github) lines.push('::group::Time per test', ...slowest.map(test => `${test.seconds.toFixed(1).padStart(6)}s ${test.status.padEnd(7)} ${testId(test)}`), '::endgroup::');
  else if (slowest.length) lines.push('Slowest:', ...slowest.slice(0, 10).map(test => `    ${test.seconds.toFixed(1)}s ${testId(test)}`));
  return lines;
}

export function runSummary(review, title) {
  const rows = review.failed.map(test => `- **${testId(test)}** (${test.seconds.toFixed(1)}s): \`${failureSummary(test.detail)[0]?.replace(/`/g, "'") ?? ''}\``);
  return [`### ${review.complete ? '✅' : '❌'} ${title}`, '', `${review.passed} passed, ${review.failed.length} failed, ${review.skipped} skipped, ${review.missing.length} never ran`, '',
    ...rows, ...review.missing.map(id => `- ${id}: never ran`), ...review.skippedCore.map(id => `- ${id}: core flow skipped`), ''].join('\n');
}
