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
    complete: !fault && declared.some(test => test.core) && !of('failed').length && !missing.length && !skippedCore.length };
}

const lines = text => text.split(/\r?\n/);
export function failureSummary(detail) {
  const all = lines(detail).filter(line => line.trim()), firstFrame = all.findIndex(line => /^\s*at /.test(line));
  return [...all.slice(0, firstFrame < 0 ? undefined : Math.max(1, firstFrame)).slice(0, 6), ...all.filter(line => /^\s*at com\.melo\.android\./.test(line)).slice(0, 4)]
    .map(line => line.trim().slice(0, 500));
}

// What the runner itself logged on the device. Gradle writes its result files only
// at the end, so after a hang or a lost device this is all there is.
export function loggedTests(log) {
  const tests = new Map();
  for (const line of lines(log)) {
    const [, event, name, className] = /\sTestRunner\s*: (started|finished|failed|assumption failed): ([^(]+)\(([\w.$]+)\)/.exec(line) ?? [];
    if (!event) continue;
    const test = tests.get(`${className}.${name}`) ?? { className, name, seconds: 0, status: 'running', detail: '' };
    if (event === 'started') { test.status = 'running'; test.detail = ''; }
    else if (event === 'failed') { test.status = 'failed'; test.detail = 'Failed according to the device log; Gradle wrote no details'; }
    else if (event === 'assumption failed') test.status = 'skipped';
    else if (event === 'finished' && test.status === 'running') test.status = 'passed';
    tests.set(`${className}.${name}`, test);
  }
  return [...tests.values()];
}

// Why the app process went away, from a log recorded while the tests ran.
export function crashLines(log, { perCrash = 18, limit = 80 } = {}) {
  const found = [], java = new Map();
  let native = 0;
  const keep = line => found.push(line.slice(0, 400));
  for (const line of lines(log)) {
    const pid = line.trim().split(/\s+/)[2];
    if (/\sE AndroidRuntime: /.test(line)) {
      // The second line of a report names the process; other apps are dropped there.
      if (line.includes('FATAL EXCEPTION')) java.set(pid, { left: perCrash, held: [line] });
      const crash = java.get(pid);
      if (!crash || line.includes('FATAL EXCEPTION')) continue;
      if (crash.held) {
        if (!/AndroidRuntime: Process: /.test(line)) { crash.held.push(line); if (crash.held.length > 3) java.delete(pid); continue; }
        if (!/Process: com\.melo\.android[,:\s]/.test(line)) { java.delete(pid); continue; }
        crash.held.forEach(keep); crash.held = undefined;
      }
      if (crash.left-- > 0 || line.includes('Caused by:')) keep(line);
    } else if (/\sF DEBUG\s*:/.test(line)) {
      if (line.includes('>>> com.melo.android')) native = perCrash;
      if (native-- > 0) keep(line);
    } else if (/ANR in com\.melo\.android|lowmemorykiller: Kill 'com\.melo\.android|Killing \d+:com\.melo\.android(?!.*(?:finished inst|start instr|deletePackage|pkg removed))|Process com\.melo\.android \(pid \d+\) has died/.test(line)) keep(line);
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
