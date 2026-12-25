import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLiveRuns } from '../src/runtime/liveRuns.js';

test('the build includes the run monitor', async () => {
  assert.match(await readFile('scripts/build-desktop-app.sh', 'utf8'), /desktop-app\/RunMonitor\.swift/);
});

// The Swift reader against the real registry over loopback HTTP: it counts what
// runs, tells each notice once, and has nothing running after the service is gone.
test('the Mac app follows the runs of the service', { skip: process.platform !== 'darwin', timeout: 120_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'melo-run-monitor-'));
  const runs = createLiveRuns(), tokens = new Set();
  const server = createServer(async (request, response) => {
    const { searchParams } = new URL(request.url, 'http://fixture');
    const number = name => searchParams.has(name) ? Number(searchParams.get(name)) : undefined;
    tokens.add(request.headers['x-melo-token']);
    const state = await runs.changes({ after: number('after'), notice: number('notice'), waitMs: searchParams.get('wait') === '1' ? 10_000 : 0 });
    response.end(JSON.stringify({ ...state, notices: state.notices.map(row => ({ ...row, notification: `notice ${row.kind}` })) }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let app;
  try {
    const entry = join(directory, 'main.swift'), binary = join(directory, 'run-monitor');
    await writeFile(entry, `
import AppKit
let monitor = RunMonitor()
monitor.present = { print("\\($0.notification) \\($0.chatId ?? "none")"); fflush(stdout) }
monitor.start(origin: URL(string: CommandLine.arguments[1])!, token: "fixture-token")
var shown = -1
Timer.scheduledTimer(withTimeInterval: 0.02, repeats: true) { _ in
  if monitor.runs.count != shown { shown = monitor.runs.count; print("runs \\(shown)"); fflush(stdout) }
}
RunLoop.main.run()
`);
    execFileSync('xcrun', ['swiftc', '-framework', 'AppKit', 'desktop-app/RunMonitor.swift', entry, '-o', binary], { timeout: 90_000 });
    app = spawn(binary, [`http://127.0.0.1:${server.address().port}`], { stdio: ['ignore', 'pipe', 'inherit'] });
    let output = '';
    app.stdout.on('data', chunk => { output += chunk; });
    const see = async text => { for (const end = Date.now() + 10_000; !output.includes(text);) { assert.ok(Date.now() < end, `${text} after:\n${output}`); await new Promise(done => setTimeout(done, 20)); } };
    await see('runs 0');
    const run = runs.open({ chatId: 'chat-1', requestId: 'one' });
    await see('runs 1');
    run.waiting('question');
    await see('notice needs_you chat-1');
    run.answered('question');
    run.finish({ result: {} });
    await see('notice done chat-1');
    assert.equal(output.match(/notice/g).length, 2);
    runs.open({ chatId: 'chat-2', requestId: 'two' });
    output = '';
    server.closeAllConnections();
    server.close();
    await see('runs 0');
    assert.deepEqual([...tokens], ['fixture-token']);
  } finally {
    app?.kill('SIGKILL');
    server.closeAllConnections();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
