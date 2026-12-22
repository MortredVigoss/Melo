import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const entities = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
const decode = text => text.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (whole, decimal, hex, name) =>
  decimal ? String.fromCodePoint(Number(decimal)) : hex ? String.fromCodePoint(parseInt(hex, 16)) : entities[name] ?? whole);
const encode = text => text.replace(/[<>&"']/g, character => `&#${character.codePointAt(0)};`);
const attribute = (tag, name) => { const value = new RegExp(`\\s${name}=(?:"([^"]*)"|'([^']*)')`).exec(tag); return decode(value?.[1] ?? value?.[2] ?? ''); };
export const testId = test => `${test.className.split('.').at(-1)}.${test.name}`;
const element = name => new RegExp(`<(?:${name})\\b((?:[^>"']|"[^"]*"|'[^']*')*?)(?:\\/>|>([\\s\\S]*?)<\\/(?:${name})>)`, 'g');
// Gradle records an unmet assumption, which is how an opt-in test skips itself, as a failure element.
const unmetAssumption = /^(?:[\w.]*\.)?AssumptionViolatedException\b/;

// The JUnit XML that Gradle writes for a connected run; its console output only
// says that something failed, never which test.
export function parseResults(xml) {
  const plain = xml.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, text) => encode(text)).replace(/<!--[\s\S]*?-->/g, '');
  return [...plain.matchAll(element('testcase'))].map(([, tag, body = '']) => {
    const problems = [...body.matchAll(element('failure|error'))].map(([, head, text = '']) => decode(text).trim() || attribute(head, 'message') || 'Failed without a message');
    const failure = problems.find(text => !unmetAssumption.test(text));
    return { className: attribute(tag, 'classname'), name: attribute(tag, 'name'), seconds: Number(attribute(tag, 'time')) || 0,
      status: failure ? 'failed' : problems.length || /<skipped\b/.test(body) ? 'skipped' : 'passed', detail: failure ?? problems[0] ?? '' };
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
  const code = source.replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|\/\*[\s\S]*?\*\/|\/\/.*$/gm, text => text.startsWith('"') ? '""' : ' ');
  const className = /^(?:\w+\s+)*class\s+(\w+)/m.exec(code)?.[1];
  const found = [...code.matchAll(/((?:@[\w.:]+(?:\((?:[^()]|\([^()]*\))*\))?\s+)+)(?:\w+\s+)*?fun\s+(?:`([^`]+)`|(\w+))/g)]
    .filter(([, annotations]) => /@Test\b/.test(annotations))
    .map(([, annotations, quoted, plain]) => ({ className, name: quoted ?? plain, core: /@CoreFlow\b/.test(annotations) }));
  const marks = code.match(/@Test\b/g)?.length ?? 0;
  if (found.length !== marks || (found.length && !className)) throw new Error(`Cannot tell which tests ${className ?? 'a source file'} declares: ${marks} @Test marks, ${found.length} read.`);
  return found;
}

export async function readDeclaredTests(directory) {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  const sources = entries.filter(entry => entry.isFile() && entry.name.endsWith('.kt'));
  return (await Promise.all(sources.map(entry => readFile(join(entry.parentPath, entry.name), 'utf8')))).flatMap(declaredTests);
}

// `fault` is why the run itself failed: Gradle, the device or the fixtures. It
// stands even when every test that reported has passed.
export function reviewRun(results, declared, { core = false, fault = '' } = {}) {
  const reported = new Set(results.map(testId));
  const expected = core ? declared.filter(test => test.core) : declared;
  const of = status => results.filter(test => test.status === status);
  const skippedIds = new Set(of('skipped').map(testId));
  const missing = expected.filter(test => !reported.has(testId(test))).map(testId);
  // Opt-in tests skip themselves in a full run. A core flow never may.
  const skippedCore = declared.filter(test => test.core && skippedIds.has(testId(test))).map(testId);
  return { passed: of('passed').length, failed: of('failed'), skipped: [...skippedIds], missing, skippedCore, fault,
    complete: !fault && expected.length > 0 && !of('failed').length && !missing.length && !skippedCore.length };
}

const lines = text => text.split(/\r?\n/);
export function failureSummary(detail) {
  const all = lines(detail).filter(line => line.trim()), firstFrame = all.findIndex(line => /^\s*at /.test(line));
  return [...all.slice(0, firstFrame < 0 ? undefined : Math.max(1, firstFrame)).slice(0, 6), ...all.filter(line => /^\s*at com\.melo\.android\./.test(line)).slice(0, 4)]
    .map(line => line.trim().slice(0, 500));
}

// Tests the runner had started but not finished: what hung, or was running when the app died.
export function unfinishedTests(log) {
  const running = new Set();
  for (const line of lines(log)) {
    const [, event, name, className] = /\sTestRunner\s*: (started|finished|failed): ([^(]+)\(([\w.$]+)\)/.exec(line) ?? [];
    if (event === 'started') running.add(testId({ className, name }));
    else if (event) running.delete(testId({ className, name }));
  }
  return [...running];
}

// Why the app process went away, from a log recorded while the tests ran.
export function crashLines(log, { perCrash = 18, limit = 80 } = {}) {
  const found = [], left = new Map();
  let tombstone = 0;
  for (const line of lines(log)) {
    const pid = line.trim().split(/\s+/)[2];
    if (/\sE AndroidRuntime: FATAL EXCEPTION|\sF libc\s*: Fatal signal/.test(line)) left.set(pid, perCrash);
    if (/\sF DEBUG\s*:.*>>> com\.melo\.android/.test(line)) tombstone = perCrash;
    const crash = /\sE AndroidRuntime:|\sF libc\s*:/.test(line) && left.has(pid), native = /\sF DEBUG\s*:/.test(line) && tombstone > 0;
    if ((crash && (left.get(pid) > 0 || /Caused by:/.test(line))) || native
      || /ANR in com\.melo\.android|lowmemorykiller: Kill 'com\.melo\.android|Killing \d+:com\.melo\.android(?!.*(?:finished inst|start instr|deletePackage|pkg removed))|Process com\.melo\.android \(pid \d+\) has died/.test(line)) found.push(line.slice(0, 400));
    if (crash) left.set(pid, left.get(pid) - 1);
    if (native) tombstone--;
  }
  return found.slice(0, limit);
}

const command = text => text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const property = text => command(text).replace(/:/g, '%3A').replace(/,/g, '%2C');
// Text from a test or the device is never at the start of a line, where the CI runner would read it as a command.
const quoted = text => `    | ${text}`;
export function runReport(review, results, { title, github = false, crash = [], unfinished = [] }) {
  const report = [`${title}: ${review.passed} passed, ${review.failed.length} failed, ${review.skipped.length} skipped${review.missing.length ? `, ${review.missing.length} never ran` : ''}`];
  const annotate = (name, text) => { if (github) report.push(`::error title=${property(name)}::${command(text)}`); };
  const list = ids => [...ids.slice(0, 12).map(quoted), ...(ids.length > 12 ? [quoted(`and ${ids.length - 12} more`)] : [])];
  // First, because GitHub shows only the first few annotations of a step.
  if (review.fault) { report.push('The run itself failed:', quoted(review.fault)); annotate(title, review.fault); }
  if (review.missing.length) {
    const text = `${results.length ? 'The run ended before these tests reported a result' : 'No test reported a result'}${unfinished.length ? `; running at the end: ${unfinished.join(', ')}` : ''}`;
    report.push(`${text}:`, ...list(review.missing));
    annotate(`${review.missing.length} Android tests never ran`, text);
  }
  for (const id of review.skippedCore) { report.push(`SKIPPED core flow ${id}`); annotate(id, 'A core flow was skipped, so it proved nothing'); }
  for (const test of review.failed) {
    const summary = failureSummary(test.detail);
    report.push(`FAILED ${testId(test)} (${test.seconds.toFixed(1)}s)`, ...summary.map(quoted));
    annotate(testId(test), summary.join('\n'));
  }
  if (crash.length) report.push('App process log around the failure:', ...crash.map(quoted));
  if (review.skipped.length) report.push('Skipped themselves:', ...review.skipped.map(quoted));
  const slowest = [...results].sort((a, b) => b.seconds - a.seconds);
  if (github) report.push('::group::Time per test', ...slowest.map(test => `${test.seconds.toFixed(1).padStart(6)}s ${test.status.padEnd(7)} ${testId(test)}`), '::endgroup::');
  else if (slowest.length) report.push('Slowest:', ...slowest.slice(0, 10).map(test => `    ${test.seconds.toFixed(1)}s ${testId(test)}`));
  return report;
}

export function runSummary(review, title, { unfinished = [] } = {}) {
  const code = text => `\`${text.replace(/`/g, "'")}\``;
  return [`### ${review.complete ? '✅' : '❌'} ${title}`, '', `${review.passed} passed, ${review.failed.length} failed, ${review.skipped.length} skipped, ${review.missing.length} never ran`, '',
    ...(review.fault ? [`- The run itself failed: ${code(review.fault)}`] : []),
    ...review.failed.map(test => `- **${testId(test)}** (${test.seconds.toFixed(1)}s): ${failureSummary(test.detail).map(code).join('<br>')}`),
    ...unfinished.map(id => `- **${id}**: running when the run ended`), ...review.missing.map(id => `- ${id}: never ran`), ...review.skippedCore.map(id => `- ${id}: core flow skipped`), ''].join('\n');
}
