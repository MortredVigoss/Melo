import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { crashLines, declaredTests, parseResults, readDeclaredTests, readResults, reviewRun, runReport, runSummary } from '../android/scripts/test-results.mjs';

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
  assert.match(report, /FAILED ChatTest\.searches & reads \(3\.2s\)\n    java\.lang\.AssertionError: expected:<1> but was:<2>\n    second line\n    at com\.melo\.android\.ChatTest\.searches\(ChatTest\.kt:42\)/);
  assert.match(report, /^::error title=ChatTest\.searches & reads::java\.lang\.AssertionError: expected:<1> but was:<2>%0Asecond line/m);
  assert.match(runSummary(review, 'Run'), /❌ Run[\s\S]*\*\*ChatTest\.searches & reads\*\*/);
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
  assert.match(runReport(reviewRun([], declared), [], { title: 'Run' }).join('\n'), /No test reported a result; the build, install or launch failed first/);
  const skipped = reviewRun([row('sends', 'skipped'), row('searches & reads')], declared, { core: true });
  assert.deepEqual([skipped.complete, skipped.skippedCore], [false, ['ChatTest.sends']]);
  // Losing every marker must not turn the core run into an empty success.
  assert.equal(reviewRun([], declared.map(test => ({ ...test, core: false })), { core: true }).complete, false);
});

test('the crash excerpt keeps the app process and drops other apps', () => {
  const log = ['12-22 02:00:01.000  900  900 E AndroidRuntime: FATAL EXCEPTION: main', '12-22 02:00:01.000  900  900 E AndroidRuntime: java.lang.IllegalStateException: gone',
    '12-22 02:00:01.100  500  520 I ActivityManager: Process com.melo.android (pid 900) has died: fg  TOP', '12-22 02:00:01.200  777  777 E OtherApp: noise',
    '12-22 02:09:20.497  500  520 I ActivityManager: Killing 900:com.melo.android/u0a217 (adj 0): stop com.melo.android due to finished inst'].join('\n');
  assert.equal(crashLines(log).length, 3);
  assert.doesNotMatch(crashLines(log).join('\n'), /noise|finished inst/);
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
