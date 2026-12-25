import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sandboxSupport } from '../../src/safety/commandSandbox.js';
import { journey } from '../../src/testSupport/e2e/journey.js';
import { runSteps } from '../check-installed-app.js';
import { sandboxModel, sandboxSteps, windowModel, windowSteps } from './steps.js';

const REPOSITORY = fileURLToPath(new URL('../../', import.meta.url));

// The real server and page, with a browser page for the window. What
// desktop-app/main.swift decides (stay while a task runs, ask before quitting) is
// played here, so on this side only the steps, the server and the page are tested.
function browserShell({ melo, openPage }) {
  let page, question = null;
  const alive = () => Boolean(melo.pid());
  const leave = async () => { await page.close(); page = null; };
  const end = async () => { if (page) await leave(); await melo.stop(); };
  const show = async () => { page = await openPage(); };
  const shell = {
    api: melo, script: source => page.evaluate(source),
    state: async () => ({ ready: true, visible: Boolean(page), ...(question ? { question } : {}) }),
    close: async () => (await melo.get('/api/runs')).runs.length ? leave() : end(),
    reopen: show,
    quit: async () => { question = { buttons: ['只关窗口，继续运行', '停止任务并退出', '取消'] }; },
    press: async title => { question = null; await (title.includes('停止') ? end() : leave()); },
    running: alive, serverRunning: alive, ended: () => alive() ? null : { code: 0, signal: null },
  };
  return async () => { if (!alive()) await melo.restart(); await show(); return shell; };
}

const passes = async steps => {
  const lines = [];
  const passed = await runSteps(steps, { report: line => lines.push(line), failed: async error => { lines.push(error.stack); } });
  assert.ok(passed, lines.join('\n'));
};

test('the window steps of the installed-app check pass on the real server and page', { timeout: 120_000 }, async t => {
  const { hold, answers } = windowModel();
  await journey({ entry: 'src/server.js', locale: 'zh-CN', model: answers }, async ({ melo, model, openPage }) => {
    await passes(windowSteps({ start: browserShell({ melo, openPage }), model: Object.assign(model, { hold }), home: melo.home }));
  })(t);
});

const support = sandboxSupport();
test('the sandbox steps of the installed-app check pass on the real server and page', {
  timeout: 120_000, skip: support.kind ? false : `no sandbox on this machine (${support.reason})`,
}, async t => {
  await mkdir(join(REPOSITORY, '.tmp'), { recursive: true });
  const outside = await realpath(await mkdtemp(join(REPOSITORY, '.tmp', 'melo-check-')));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await journey({ entry: 'src/server.js', locale: 'zh-CN', model: sandboxModel().answers }, async ({ melo, openPage }) => {
    await passes(sandboxSteps({ start: browserShell({ melo, openPage }), target: join(outside, 'result.txt') }));
  })(t);
});
