import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createAndroidTaskCollector } from './android-task-report.js';
import { fixtureEmulator } from './android-target.js';
import { crashLines, readDeclaredTests, readResults, reviewRun, runReport, runSummary } from '../android/scripts/test-results.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tasks = {
  build: [':app:assembleDebug'],
  test: [':app:testDebugUnitTest'],
  daily: [':app:testDebugUnitTest', ':app:lintDebug', ':app:assembleDebug'],
  check: [':app:testDebugUnitTest', ':app:lintDebug', ':app:assembleDebug', ':app:assembleRelease'],
  // Both APKs of an emulator run, so CI can compile them before it boots one.
  apks: [':app:assembleDebug', ':app:assembleDebugAndroidTest'],
  // Every emulator test, or only the flows marked @CoreFlow.
  connected: [':app:connectedDebugAndroidTest'],
  core: [':app:connectedDebugAndroidTest', '-Pandroid.testInstrumentationRunnerArguments.annotation=com.melo.android.CoreFlow'],
};
const onEmulator = ['connected', 'core'].includes(process.argv[2]);
const selected = tasks[process.argv[2]];
if (!selected || process.argv.length !== 3) {
  console.error('Usage: node scripts/android.mjs build|test|daily|check|apks|connected|core');
  process.exit(2);
}
const env = { ...process.env };
// The WSL workspace may share one SDK across projects; Android Studio/local.properties
// and an explicitly selected SDK always take precedence.
const workspaceSdk = resolve(root, '..', '.android-sdk');
if (!env.ANDROID_HOME && !env.ANDROID_SDK_ROOT && !existsSync(resolve(root, 'android', 'local.properties')) && existsSync(workspaceSdk)) env.ANDROID_HOME = workspaceSdk;
const windows = process.platform === 'win32';
let server;
let reversePort;
let reportReversePort;
let reportCollector;
let mediaFixtureInstalled = false;
let deviceLog;
const deviceLogPath = resolve(root, '.tmp/android-fixture-logcat.log');
const resultsPath = resolve(root, 'android/app/build/outputs/androidTest-results/connected');
const sdk = env.ANDROID_HOME || env.ANDROID_SDK_ROOT;
const adb = sdk ? resolve(sdk, 'platform-tools', windows ? 'adb.exe' : 'adb') : 'adb';
let status = 1;
const evaluationId = randomUUID();
try {
  if (onEmulator) {
    const devices = spawnSync(adb, ['devices'], {env, encoding: 'utf8'});
    if (devices.status !== 0) throw new Error('Unable to inspect ADB targets; no runtime fixtures were launched.');
    env.ANDROID_SERIAL = fixtureEmulator(devices.stdout, env.ANDROID_SERIAL);
    // This package deliberately shares Bilibili's name to exercise ACTION_VIEW.
    // Only install after the existing guard has selected a single owned Emulator.
    const localProperties = resolve(root, 'android/local.properties');
    const localSdk = existsSync(localProperties) ? /^sdk\.dir\s*=\s*(.+)$/m.exec(readFileSync(localProperties, 'utf8'))?.[1]?.trim().replace(/\\([\\: ])/g, '$1') : undefined;
    const fixtureSdk = sdk || localSdk;
    if (!fixtureSdk) throw new Error('Set ANDROID_HOME or sdk.dir to build the isolated media-link fixture.');
    const fixtureOutput = resolve(root, '.tmp/android-media-link-fixture');
    const fixtureBuild = spawnSync(windows ? 'python' : 'python3', [resolve(root, 'android/test-fixtures/media-link/build.py'), '--sdk', fixtureSdk, '--output', fixtureOutput], { env, stdio: 'inherit' });
    if (fixtureBuild.status !== 0) throw new Error('Unable to build the isolated media-link receiver; no media tests were launched.');
    const fixtureInstall = spawnSync(adb, ['install', '-r', resolve(fixtureOutput, 'media-link-fixture.apk')], { env, stdio: 'inherit' });
    if (fixtureInstall.status !== 0) throw new Error('Unable to install the media-link receiver on the selected Emulator.');
    mediaFixtureInstalled = true;
    const { createSyncServer } = await import('../mobile-sync/server.js');
    const scratch = resolve(root, '.tmp');
    await mkdir(scratch, { recursive: true });
    const directory = await mkdtemp(resolve(scratch, 'android-sync-fixture-'));
    server = createSyncServer({ token: 'android-instrumentation-fixture-token-only', directory });
    await new Promise((accept, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', accept); });
    reversePort = `tcp:${server.address().port}`;
    const reverse = spawnSync(adb, ['reverse', reversePort, reversePort], { env, stdio: 'inherit' });
    if (reverse.status !== 0) throw new Error('ADB reverse failed; connect an Emulator and set ANDROID_SERIAL if needed.');
    reportCollector = await createAndroidTaskCollector(evaluationId);
    reportReversePort = `tcp:${reportCollector.port}`;
    const reportReverse = spawnSync(adb, ['reverse', reportReversePort, reportReversePort], { env, stdio: 'inherit' });
    if (reportReverse.status !== 0) throw new Error('ADB reverse for task report collection failed.');
    selected.push(`-Pandroid.testInstrumentationRunnerArguments.taskReportEndpoint=http://127.0.0.1:${reportCollector.port}/task-eval`);
    selected.push(`-Pandroid.testInstrumentationRunnerArguments.taskEvaluationId=${evaluationId}`);
    selected.push(`-Pandroid.testInstrumentationRunnerArguments.syncEndpoint=http://127.0.0.1:${server.address().port}/v1/sync`);
    console.log('Using the existing Node mobile-sync server with isolated local fixture storage.');
    // Results of an earlier run must not stand in for this one. The device log is
    // recorded from the start: its ring buffer is too small to still hold an early
    // crash when the run ends.
    await rm(resultsPath, { recursive: true, force: true });
    const logFile = openSync(deviceLogPath, 'w');
    deviceLog = spawn(adb, ['logcat', '-v', 'threadtime'], { env, stdio: ['ignore', logFile, 'ignore'] });
    deviceLog.once('error', () => {});
    closeSync(logFile);
  }
  // Lint and R8 can otherwise compete for several GiB while an Emulator is running.
  const batches = process.argv[2] === 'check'
    ? [[':app:testDebugUnitTest'], [':app:lintDebug', ':app:assembleDebug'], [':app:assembleRelease']]
    : [selected];
  for (const batch of batches) {
    // Reuse compilation, but execute the selected JVM tests on every check.
    // Gradle's task-local --rerun avoids rebuilding unrelated compilation tasks.
    const invocation = batch.flatMap(task => task === ':app:testDebugUnitTest' ? [task, '--rerun'] : [task]);
    status = await new Promise((accept, reject) => {
      const child = spawn(windows ? 'gradlew.bat' : './gradlew', invocation, {
        cwd: resolve(root, 'android'), env, stdio: 'inherit', shell: windows,
      });
      child.once('error', reject); child.once('exit', code => accept(code ?? 1));
    });
    if (status !== 0) break;
  }
  if (deviceLog) { deviceLog.kill(); deviceLog = undefined; }
  if (onEmulator) {
    const title = process.argv[2] === 'core' ? 'Android core flows' : 'All Android emulator tests';
    const results = await readResults(resultsPath);
    const review = reviewRun(results, await readDeclaredTests(resolve(root, 'android/app/src/androidTest')), { core: process.argv[2] === 'core' });
    const crash = review.complete ? [] : crashLines(await readFile(deviceLogPath, 'utf8'));
    console.log(runReport(review, results, { title, crash, github: env.GITHUB_ACTIONS === 'true' }).join('\n'));
    if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, runSummary(review, title));
    if (!review.complete && status === 0) status = 1;
  }
  if (onEmulator && status === 0) {
    const report = reportCollector.read();
    await writeFile(resolve(root, '.tmp/agent-task-eval-android.json'), JSON.stringify(report, null, 2));
  }
} catch (error) {
  status = 1;
  console.error(error.message);
} finally {
  if (deviceLog) deviceLog.kill();
  if (reportReversePort) spawnSync(adb, ['reverse', '--remove', reportReversePort], { env, stdio: 'inherit' });
  if (reportCollector) await reportCollector.close();
  if (mediaFixtureInstalled) spawnSync(adb, ['uninstall', 'tv.danmaku.bili'], { env, stdio: 'inherit' });
  if (reversePort) spawnSync(adb, ['reverse', '--remove', reversePort], { env, stdio: 'inherit' });
  if (server) await new Promise(accept => server.close(accept));
}
process.exitCode = status;
