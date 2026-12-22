import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { crashLines, declaredTests, loggedTests, parseResults, readDeclaredTests, readResults, reviewRun, runReport, runSummary } from '../android/scripts/test-results.mjs';

const xml = `<?xml version='1.0' encoding='UTF-8' ?>
<testsuite name="test(AVD) - 16" tests="3" failures="1" errors="0" skipped="1" time="4.5">
  <properties />
  <testcase name="sends" classname="com.example.ChatTest" time="1.25" />
  <testcase name="searches &amp; reads" classname="com.example.ChatTest" time="3.2">
    <failure>java.lang.AssertionError: expected:&lt;1&gt; but was:&lt;2&gt;
second line
	at org.junit.Assert.fail(Assert.java:89)
	at com.melo.android.ChatTest.searches(ChatTest.kt:42)
</failure>
  </testcase>
  <testcase name="live" classname="com.example.ChatTest" time="0.0"><skipped /></testcase>
  <testcase name="optIn" classname="com.example.ChatTest" time="0.0"><failure>org.junit.AssumptionViolatedException: opt-in only
	at com.melo.android.ChatTest.optIn(ChatTest.kt:50)</failure></testcase>
</testsuite>`;
const source = `package com.example
/** Mentions @CoreFlow and @Test fun documented() without declaring one. */
class ChatTest {
    // @Test fun commentedOut() {}
    @CoreFlow @Test fun sends() {}
    @Test
    @CoreFlow
    fun \`searches & reads\`() = runBlocking {}
    @Test fun live() {}
    private fun helper() {}
}`;

test('results name each failed test with its error and its line in the app tests', () => {
  const results = parseResults(xml);
  assert.deepEqual(results.map(({ name, status, seconds }) => [name, status, seconds]), [['sends', 'passed', 1.25], ['searches & reads', 'failed', 3.2], ['live', 'skipped', 0], ['optIn', 'skipped', 0]]);
  const review = reviewRun(results, declaredTests(source));
  assert.equal(review.complete, false);
  const report = runReport(review, results, { title: 'Run', github: true }).join('\n');
  assert.match(report, /FAILED ChatTest\.searches & reads \(3\.2s\)\n    \| java\.lang\.AssertionError: expected:<1> but was:<2>\n    \| second line\n    \| at com\.melo\.android\.ChatTest\.searches\(ChatTest\.kt:42\)/);
  assert.match(report, /^::error title=ChatTest\.searches & reads::java\.lang\.AssertionError: expected:<1> but was:<2>%0Asecond line/m);
  assert.match(runSummary(review, 'Run'), /❌ Run[\s\S]*\*\*ChatTest\.searches & reads\*\*.*ChatTest\.kt:42/);
});

test('sources declare the tests and the core flows, comments and helpers do not', () => {
  assert.deepEqual(declaredTests(source), [
    { className: 'ChatTest', name: 'sends', core: true },
    { className: 'ChatTest', name: 'searches & reads', core: true },
    { className: 'ChatTest', name: 'live', core: false },
  ]);
});

test('a run is complete only when every expected test reported and no core flow was skipped', () => {
  const declared = declaredTests(source), row = (name, status = 'passed') => ({ className: 'com.example.ChatTest', name, seconds: 1, status, detail: '' });
  const all = [row('sends'), row('searches & reads'), row('live', 'skipped')];
  assert.equal(reviewRun(all, declared).complete, true);
  assert.equal(reviewRun(all.slice(0, 2), declared, { core: true }).complete, true);
  // The process died after the first test.
  const stopped = reviewRun([row('sends')], declared);
  assert.deepEqual([stopped.complete, stopped.missing], [false, ['ChatTest.searches & reads', 'ChatTest.live']]);
  assert.match(runReport(stopped, [row('sends')], { title: 'Run' }).join('\n'), /2 never ran[\s\S]*The run ended before/);
  assert.match(runReport(reviewRun([], declared), [], { title: 'Run' }).join('\n'), /No test reported a result/);
  for (const core of [true, false]) {
    const skipped = reviewRun([row('sends', 'skipped'), row('searches & reads'), row('live')], declared, { core });
    assert.deepEqual([skipped.complete, skipped.skippedCore], [false, ['ChatTest.sends']]);
  }
  // Two result files: a pass in one must not hide a skip in the other.
  assert.equal(reviewRun([...all, row('sends', 'skipped')], declared).complete, false);
  // Gradle or the device failed although every test passed.
  const broken = reviewRun(all, declared, { fault: 'Gradle ended with exit code 1' });
  assert.equal(broken.complete, false);
  assert.match(runReport(broken, all, { title: 'Run', github: true }).join('\n'), /::error title=Run::Gradle ended with exit code 1/);
  assert.match(runSummary(broken, 'Run'), /❌ Run[\s\S]*Gradle ended with exit code 1/);
  // Losing every marker must not turn the core run into an empty success.
  assert.equal(reviewRun([], declared.map(test => ({ ...test, core: false })), { core: true }).complete, false);
});

test('the crash excerpt keeps the app process and drops other apps', () => {
  const log = ['12-22 02:00:01.000  900  900 E AndroidRuntime: FATAL EXCEPTION: main', '12-22 02:00:01.000  900  900 E AndroidRuntime: Process: com.melo.android, PID: 900', '12-22 02:00:01.000  900  900 E AndroidRuntime: java.lang.IllegalStateException: gone',
    '12-22 02:00:01.100  500  520 I ActivityManager: Process com.melo.android (pid 900) has died: fg  TOP', '12-22 02:00:01.200  777  777 E OtherApp: noise',
    '12-22 02:09:20.497  500  520 I ActivityManager: Killing 900:com.melo.android/u0a217 (adj 0): stop com.melo.android due to finished inst'].join('\n');
  assert.equal(crashLines(log).length, 4);
  assert.doesNotMatch(crashLines(log).join('\n'), /noise|finished inst/);
});

test('a long crash keeps its first lines and causes, and a native crash only the app process', () => {
  const at = '12-22 02:00:01.000  900  900 ';
  const java = [`${at}E AndroidRuntime: FATAL EXCEPTION: main`, `${at}E AndroidRuntime: Process: com.melo.android, PID: 900`, ...Array.from({ length: 90 }, (_, i) => `${at}E AndroidRuntime: \tat frame${i}`), `${at}E AndroidRuntime: Caused by: java.io.IOException: closed`];
  const other = Array.from({ length: 90 }, (_, i) => `12-22 02:00:02.000  950  950 F DEBUG   : other${i}`);
  const elsewhere = Array.from({ length: 9 }, (_, i) => [`x 1 ${i} ${i} E AndroidRuntime: FATAL EXCEPTION: main`, `x 1 ${i} ${i} E AndroidRuntime: Process: com.example.other, PID: ${i}`, `x 1 ${i} ${i} E AndroidRuntime: other${i}`]).flat();
  const kept = crashLines([...elsewhere, ...java, ...other, '12-22 02:00:03.000  960  960 F DEBUG   : pid: 900, tid: 901, name: x  >>> com.melo.android <<<'].join('\n'));
  assert.match(kept[0], /FATAL EXCEPTION/);
  assert.ok(kept.some(line => line.includes('Caused by')) && kept.length < 30);
  assert.equal(kept.filter(line => line.includes('other')).length, 0);
  assert.match(kept.at(-1), />>> com\.melo\.android/);
});

test('without result files the device log still tells failed, finished and hanging tests apart', () => {
  const log = ['started: sends', 'finished: sends', 'started: reads', 'failed: reads', 'finished: reads', 'started: optIn', 'assumption failed: optIn', 'finished: optIn', 'started: live']
    .map(event => `12-22 02:00:01.000  900  910 I TestRunner: ${event}(com.example.ChatTest)`).join('\n');
  assert.deepEqual(loggedTests(log).map(test => [test.name, test.status]), [['sends', 'passed'], ['reads', 'failed'], ['optIn', 'skipped'], ['live', 'running']]);
});

test('unusual result files keep a failure a failure', () => {
  const read = body => parseResults(`<testsuite><testcase name='say "hi"' classname="a.B" time="1">${body}</testcase></testsuite>`)[0];
  assert.deepEqual([read('').name, read('').status], ['say "hi"', 'passed']);
  assert.equal(read('<failure><![CDATA[expected <skipped> </testcase>]]></failure>').status, 'failed');
  assert.equal(read('<system-out><![CDATA[</testcase>]]></system-out><failure>boom</failure>').detail, 'boom');
  assert.equal(read('<failure>org.junit.AssumptionViolatedException: no</failure><failure>real</failure>').status, 'failed');
  assert.equal(read('<failure/>').status, 'failed');
  // Failure text can never start a line, where the CI runner would take it for a command.
  const results = [{ ...read('<failure>::add-mask::x</failure>') }];
  assert.doesNotMatch(runReport(reviewRun(results, []), results, { title: 'Run' }).join('\n'), /^\s*::/m);
});

test('every emulator test in the app sources is read, and the core flows are marked', async () => {
  const declared = await readDeclaredTests(fileURLToPath(new URL('../android/app/src/androidTest', import.meta.url)));
  assert.equal(new Set(declared.map(test => `${test.className}.${test.name}`)).size, declared.length);
  assert.ok(declared.filter(test => test.core).length >= 10, 'most core flows lost their marker');
  const tricky = 'class A {\n val any = "*/*" /* note */\n @CoreFlow @Test // why\n fun a() {}\n @Test(timeout = limit()) fun b() {}\n}';
  assert.deepEqual(declaredTests(tricky).map(test => [test.name, test.core]), [['a', true], ['b', false]]);
  assert.throws(() => declaredTests('class A { @Test val broken = 1 }'), /Cannot tell which tests A declares/);
});

test('results and sources are read from nested folders and a missing result folder is empty', async () => {
  const root = await mkdtemp(join(tmpdir(), 'melo-android-results-'));
  try {
    await mkdir(join(root, 'connected/debug'), { recursive: true }); await mkdir(join(root, 'java/com'), { recursive: true });
    await writeFile(join(root, 'connected/debug/TEST-device.xml'), xml); await writeFile(join(root, 'connected/debug/other.xml'), xml); await writeFile(join(root, 'java/com/ChatTest.kt'), source);
    assert.equal((await readResults(join(root, 'connected'))).length, 4);
    assert.deepEqual(await readResults(join(root, 'absent')), []);
    assert.equal((await readDeclaredTests(join(root, 'java'))).length, 3);
  } finally { await rm(root, { recursive: true, force: true }); }
});
