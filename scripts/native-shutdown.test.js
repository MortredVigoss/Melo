import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createLiveRuns } from '../src/runtime/liveRuns.js';

test('native exit waits for its child and bounds an unresponsive shutdown', { skip: process.platform !== 'darwin', timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'melo-native-shutdown-'));
  try {
    const entry = join(directory, 'main.swift');
    await writeFile(entry, `
import Foundation
import Darwin
let node = CommandLine.arguments[1]
func check(_ source: String, timeout: Double, expected: Int32, minimum: Double) {
  let child = Process()
  child.executableURL = URL(fileURLWithPath: node)
  child.arguments = ["-e", source]
  let output = Pipe()
  child.standardOutput = output
  try! child.run()
  _ = output.fileHandleForReading.availableData
  var finished = false
  let start = Date()
  ProcessShutdown.stop(child, timeout: timeout) { finished = true }
  precondition(!finished, "returned before child exit")
  while !finished && Date().timeIntervalSince(start) < 5 {
    RunLoop.current.run(until: Date().addingTimeInterval(0.02))
  }
  precondition(finished && !child.isRunning, "child remains alive")
  precondition(Date().timeIntervalSince(start) >= minimum, "did not wait for graceful exit")
  precondition(child.terminationStatus == expected, "wrong termination result")
}
check("process.on('SIGTERM',()=>setTimeout(()=>process.exit(0),150)); console.log('ready'); setInterval(()=>{},1000)", timeout: 2, expected: 0, minimum: 0.15)
check("process.on('SIGTERM',()=>{}); console.log('ready'); setInterval(()=>{},1000)", timeout: 0.2, expected: SIGKILL, minimum: 0.2)
var noChildFinished = false
ProcessShutdown.stop(nil) { noChildFinished = true }
precondition(noChildFinished)
print("native shutdown passed")
`);
    const binary = join(directory, 'shutdown-test');
    execFileSync('xcrun', ['swiftc', 'desktop-app/ProcessShutdown.swift', entry, '-o', binary], { timeout: 20000 });
    assert.match(execFileSync(binary, [process.execPath], { encoding: 'utf8', timeout: 8000 }), /native shutdown passed/);
    // Unlike a normal RunLoop, AppKit's .terminateLater suspends default-mode
    // timers. Exercise the actual termination mode so a Timer-based waiter
    // cannot pass the fixture while hanging the installed application.
    await writeFile(entry, `
import AppKit
final class ShutdownDelegate: NSObject, NSApplicationDelegate {
  let child = Process()
  func applicationDidFinishLaunching(_ notification: Notification) {
    child.executableURL = URL(fileURLWithPath: CommandLine.arguments[1])
    child.arguments = ["-e", "process.on('SIGTERM',()=>setTimeout(()=>process.exit(0),150)); console.log('ready'); setInterval(()=>{},1000)"]
    let output = Pipe()
    child.standardOutput = output
    try! child.run()
    _ = output.fileHandleForReading.availableData
    DispatchQueue.main.async { NSApp.terminate(nil) }
  }
  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    ProcessShutdown.stop(child) { sender.reply(toApplicationShouldTerminate: true) }
    return .terminateLater
  }
  func applicationWillTerminate(_ notification: Notification) {
    precondition(!child.isRunning)
    print("AppKit termination passed")
  }
}
let app = NSApplication.shared
let delegate = ShutdownDelegate()
app.setActivationPolicy(.prohibited)
app.delegate = delegate
app.run()
`);
    execFileSync('xcrun', ['swiftc', '-framework', 'AppKit', 'desktop-app/ProcessShutdown.swift', entry, '-o', binary], { timeout: 20000 });
    assert.match(execFileSync(binary, [process.execPath], { encoding: 'utf8', timeout: 8000 }), /AppKit termination passed/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

// The sources and options of the real build: it stops an app that no longer compiles before anyone installs it.
test('the whole Mac app compiles', { skip: process.platform !== 'darwin', timeout: 240_000 }, async () => {
  const build = await readFile('scripts/build-desktop-app.sh', 'utf8');
  const args = build.slice(build.indexOf('\nswiftc'), build.indexOf('-o "$BUILD_DIR')).match(/-framework \w+|-parse-as-library|\$PROJECT_DIR\/[\w/-]+\.swift/g)
    .flatMap(arg => arg.replace('$PROJECT_DIR/', '').split(' '));
  assert.ok(['desktop-app/main.swift', 'desktop-app/RunMonitor.swift', 'WebKit'].every(arg => args.includes(arg)), args.join(' '));
  execFileSync('xcrun', ['swiftc', '-typecheck', ...args], { timeout: 230_000, stdio: ['ignore', 'inherit', 'inherit'] });
});

// The Swift reader against the real registry over loopback HTTP: it counts what
// runs, tells each notice once and only to a user who is away, takes back what is
// answered, and has nothing running after the service is gone.
test('the Mac app follows the runs of the service', { skip: process.platform !== 'darwin', timeout: 120_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'melo-run-monitor-'));
  const runs = createLiveRuns(), tokens = new Set(), others = [];
  let pending = 1, breakNext = false, failed = false;
  const recovery = [];
  const server = createServer(async (request, response) => {
    const { pathname, searchParams } = new URL(request.url, 'http://fixture');
    const number = name => searchParams.has(name) ? Number(searchParams.get(name)) : undefined;
    tokens.add(request.headers['x-melo-token']);
    if (pathname === '/api/scheduled-tasks/pending') { response.end(JSON.stringify({ ok: true, pending })); return; }
    if (failed) recovery.push(searchParams);
    const state = await runs.changes({ after: number('after'), notice: number('notice'), waitMs: searchParams.get('wait') === '1' ? 10_000 : 0 });
    if (breakNext) { breakNext = false; failed = true; response.end('{'); return; }
    response.end(JSON.stringify({ ...state, notices: [...state.notices.map(row => ({ ...row, notification: `notice ${row.kind}` })), ...others.splice(0)] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let app;
  try {
    const entry = join(directory, 'main.swift'), binary = join(directory, 'run-monitor');
    await writeFile(entry, `
import AppKit
func say(_ text: String) { print(text); fflush(stdout) }
let monitor = RunMonitor()
var inFront = false
monitor.windowInFront = { inFront }
monitor.present = { notice, waiting in say("\\(notice.notification) \\(notice.chatId ?? "none") waiting=\\(waiting)") }
monitor.withdraw = { runIds in say("taken back \\(runIds.sorted().joined(separator: ","))") }
monitor.start(origin: URL(string: CommandLine.arguments[1])!, token: "fixture-token")
var available: Bool?
var shown = -1
Timer.scheduledTimer(withTimeInterval: 0.02, repeats: true) { _ in
  if available != !monitor.stateUnknown {
    available = !monitor.stateUnknown
    say("known \\(available!) protected \\(monitor.protectsWork) count \\(monitor.runs.count)")
  }
  if monitor.runs.count != shown { shown = monitor.runs.count; say("runs \\(shown)") }
}
DispatchQueue.global().async {
  while let line = readLine() {
    DispatchQueue.main.async {
      switch line {
      case "stop": monitor.stop()
      case "front": inFront = true
      case "away": inFront = false; monitor.windowLeft()
      default: monitor.somethingIsPlanned { planned in say("planned \\(planned)") }
      }
      say("did \\(line)")
    }
  }
}
RunLoop.main.run()
`);
    execFileSync('xcrun', ['swiftc', '-framework', 'AppKit', 'desktop-app/RunMonitor.swift', entry, '-o', binary], { timeout: 90_000 });
    app = spawn(binary, [`http://127.0.0.1:${server.address().port}`], { stdio: ['pipe', 'pipe', 'inherit'] });
    let output = '', heard = '';
    app.stdout.on('data', chunk => { output += chunk; heard += chunk; });
    const ended = once(app, 'exit').then(() => 'ended');
    // Takes the next line that says this, after the ones taken before. The limit only bounds a wait that never ends.
    const see = async text => {
      const late = new Promise(resolve => setTimeout(resolve, 60_000, 'late').unref());
      while (!output.includes(text)) {
        const event = await Promise.race([once(app.stdout, 'data'), ended, late]);
        assert.ok(Array.isArray(event), `no "${text}" (${event}) after:\n${heard}`);
      }
      output = output.slice(output.indexOf(text) + text.length);
    };
    const tell = async line => { app.stdin.write(`${line}\n`); await see(`did ${line}`); };
    await see('runs 0');
    const run = runs.open({ chatId: 'chat-1', requestId: 'one' });
    await see('runs 1');
    run.waiting('question');
    await see('notice needs_you chat-1 waiting=true');
    run.answered('question');
    await see(`taken back ${run.run.runId}`);
    run.finish({ result: {} });
    await see('notice done chat-1 waiting=false');
    await see('runs 0');
    runs.seen({ chatId: 'chat-1' });
    await see(`taken back ${run.run.runId}`);

    // The card appears in front of the user: it is told when they leave without an answer, and only then.
    await tell('front');
    const seen = runs.open({ chatId: 'chat-3', requestId: 'three' });
    await see('runs 1');
    seen.waiting('question');
    // The next run shows that the app has read the state with the card.
    const second = runs.open({ chatId: 'chat-4', requestId: 'four' });
    await see('runs 2');
    assert.doesNotMatch(heard, /chat-3/);
    await tell('away');
    assert.match(heard, /notice needs_you chat-3 waiting=true\ndid away/);
    await tell('front');
    await tell('away');
    assert.equal(heard.match(/chat-3/g).length, 1, 'told once');
    // Back in the window the user answers there, and the task ends there too.
    await tell('front');
    seen.answered('question');
    await see(`taken back ${seen.run.runId}`);
    seen.finish({ result: {} });
    await see('runs 1');
    // One that is answered in front of the user is never told.
    second.waiting('question');
    second.answered('question');
    second.finish({ result: {} });
    await see('runs 0');
    await tell('away');
    assert.doesNotMatch(heard, /chat-4/);

    // A reminder is told like the end of a run, and taken back once its conversation has been seen.
    runs.announce({ kind: 'reminder', id: 'first', chatId: 'chat-6' });
    await see('notice reminder chat-6 waiting=false');
    runs.seen({ chatId: 'chat-6' });
    await see('taken back reminder_first');

    // A notice without a run, with and without the empty fields.
    others.push({ id: 1, notification: 'other first' }, { id: 2, runId: null, chatId: null, notification: 'other second' });
    const last = runs.open({ chatId: 'chat-5', requestId: 'five', notify: false });
    await see('other first none waiting=false');
    await see('other second none waiting=false');
    await see('runs 1');
    last.finish({ result: {} });
    await see('runs 0');
    await tell('plans');
    await see('planned true');
    pending = 0;
    await tell('plans');
    await see('planned false');

    // The app has to know of this run before the service goes; otherwise there is nothing for it to clear.
    runs.open({ chatId: 'chat-2', requestId: 'two' });
    await see('runs 1');
    // A broken response is not a service stop. The next request takes a
    // full snapshot immediately and the old count protects Quit meanwhile.
    breakNext = true;
    const newer = runs.open({ chatId: 'chat-7', requestId: 'seven', notify: false });
    await see('known false protected true count 1');
    await see('known true protected true count 2');
    assert.equal(recovery[0].has('after'), false);
    assert.equal(recovery[0].has('wait'), false);
    assert.ok(recovery[0].has('notice'));
    newer.finish({ result: {} });
    await see('runs 1');
    server.closeAllConnections();
    server.close();
    await see('known false protected true count 1');
    await tell('stop');
    await see('known true protected false count 0');
    await see('runs 0');
    assert.equal(heard.match(/notice/g).length, 4);
    assert.deepEqual([...tokens], ['fixture-token']);
  } finally {
    app?.kill('SIGKILL');
    server.closeAllConnections();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
