import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { runSdcpp } from './sdcppEngine.js';
import { imageTool } from '../tools/builtins/imageTool.js';
import { runImageTaskWithReceipt } from '../services/chat/imageTask.js';
import { addSupplement, beginSupplements, endSupplements, readSupplements } from '../services/chat/supplements.js';
import { runWithRequestContext } from '../runtime/requestScope.js';
import { limitsFound } from '../testSupport/messageReading.js';

// Replace the last process boundary, not the turn, command builder or file output.
async function fixture(t) {
  const rootPath = await mkdtemp(join(tmpdir(), 'melo-sdcpp-check-'));
  t.after(() => rm(rootPath, { force: true, recursive: true }));
  const binary = join(rootPath, 'fixture'), model = join(rootPath, 'model');
  for (const path of [binary, model]) writeFileSync(path, 'fixture');
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'white' } }).png().toBuffer();
  const spawn = t.mock.method(childProcess, 'spawn', (file, args) => {
    assert.equal(file, binary);
    const child = new EventEmitter();
    child.kill = () => {};
    writeFileSync(args[args.indexOf('--output') + 1], png);
    queueMicrotask(() => child.emit('close', 0));
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  const run = beginSupplements(t.name);
  t.after(() => endSupplements(t.name, run));
  const policy = run.access.bind();
  const context = { requestToolPolicy: policy };
  return {
    config: { sdcppBinary: binary, sdcppModelPath: model, imageSettings: { engine: 'sdcpp' } },
    workspace: { rootPath }, context, calls: () => spawn.mock.callCount(),
    options: { binary, model, prompt: 'landscape', output: join(rootPath, 'sample.png') },
    amend: () => assert.ok(addSupplement(t.name, 'new instruction')),
    read: reader => readSupplements(t.name, {}, reader),
    invoke: work => runWithRequestContext(context, work),
  };
}

for (const limit of ['generateMedia', 'generate_media', 'noNetwork']) {
  test('the local batch rechecks a concrete generation at each step: ' + limit, async t => {
    const f = await fixture(t);
    f.read(async () => limitsFound(limit));
    let started = 0;
    const result = await f.invoke(() => runImageTaskWithReceipt({
      task: { action: 'generate', count: 2 }, config: f.config, workspace: f.workspace,
      messages: [{ role: 'user', content: 'two landscapes' }],
      onImageProgress({ artifacts }) { if (artifacts.length === 1) f.amend(); },
      sseEmitter(type, event) { if (event?.kind === 'operation' && event.status === 'running') started++; },
    }));
    const permitted = limit === 'noNetwork';
    assert.equal(f.calls(), permitted ? 2 : 1);
    assert.equal(started, f.calls(), 'a known refusal does not even start a step');
    assert.equal(result.completion.completedSteps, f.calls());
    assert.equal(result.completion.outcome, permitted ? 'completed' : 'partial');
    if (!permitted) assert.equal(result.completion.reason, 'IMAGE_PERMISSION_REVOKED');
  });
}

for (const mode of ['denied', 'offline', 'aborted', 'already-stopped', 'unread']) {
  test('the local engine checks immediately before spawn: ' + mode, { timeout: 5000 }, async t => {
    const f = await fixture(t), signal = new AbortController();
    const first = Promise.withResolvers(), last = Promise.withResolvers();
    let reads = 0;
    if (mode === 'already-stopped') signal.abort();
    else {
      if (mode !== 'unread') f.read(() => ++reads === 1 ? first.promise : last.promise);
      f.amend();
    }
    const result = f.invoke(() => runSdcpp({ ...f.options, signal: signal.signal })).catch(error => error);
    assert.equal(f.calls(), 0);
    if (mode === 'offline' || mode === 'denied') {
      f.amend();
      first.resolve(limitsFound('noNetwork'));
      await new Promise(done => setImmediate(done));
      assert.equal(f.calls(), 0);
      last.resolve(limitsFound(mode === 'denied' ? 'generate_media' : 'delete'));
    }
    if (mode === 'aborted') signal.abort();
    const response = await result;
    assert.equal(f.calls(), mode === 'offline' ? 1 : 0);
    if (mode === 'offline') assert.ok(response.bytes > 0);
    else if (signal.signal.aborted) assert.equal(response.name, 'AbortError');
    else assert.equal(response.code, 'REQUEST_TOOL_DENIED');
  });
}

test('an ordinary image tool cannot start a local process if a withdrawal arrived during model lookup', async t => {
  const f = await fixture(t);
  f.read(async () => limitsFound('generate_media'));
  const config = { ...f.config, get sdcppModelPath() { f.amend(); return f.config.sdcppModelPath; } };
  const result = await f.invoke(() => imageTool.run({ action: 'generate', prompt: 'landscape' },
    { requestContext: f.context, config, workspacePath: f.workspace.rootPath }));
  assert.equal(f.calls(), 0);
  assert.equal(result.error, 'REQUEST_TOOL_DENIED');
});
