// Checks an installed Melo.app on a real Mac, in the two places no other test
// reaches: closing, reopening and quitting the window while a task runs, and the
// card for a command that the sandbox stopped.
//
//   npm run check:installed [-- path/to/Melo.app]
//
// It starts a second Melo with a temporary data folder, a free port, a model on
// this computer that answers from a script, and no key or setting of the user
// (installedApp/shell.js). A Melo that already runs is left alone. The steps are
// in installedApp/steps.js. Everything it made is removed at the end, also after
// a failure or Ctrl-C; a failure leaves its details in .tmp/installed-check/.
//
// Exit code: 0 all steps passed, 1 a step failed, 2 nothing was started.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { commandPolicy, policyAllows, sandboxSupport } from '../src/safety/commandSandbox.js';
import { serverText } from '../src/shared/serverText.js';
import { startModelFixture } from '../src/testSupport/e2e/modelFixture.js';
import { desktopInstallPaths } from './desktop-install-paths.js';
import { buildDriver, startShell } from './installedApp/shell.js';
import { CheckError, sandboxModel, sandboxSteps, windowModel, windowSteps } from './installedApp/steps.js';

const REPOSITORY = fileURLToPath(new URL('../', import.meta.url));
const EVIDENCE = join(REPOSITORY, '.tmp/installed-check');
const say = line => process.stdout.write(`${line}\n`);
const quiet = (file, args) => { try { return execFileSync(file, args, { encoding: 'utf8', cwd: REPOSITORY, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };

/** Runs a list of steps. After a failed one the rest is named as not checked, never as passed. */
export async function runSteps(steps, { report = say, failed = async () => {} } = {}) {
  let result = 'passed';
  for (const { title, run } of steps) {
    if (result === 'failed') { report(`－ 没测到：${title}`); continue; }
    try { await run(); report(`✓ ${title}`); }
    catch (error) {
      result = 'failed';
      report(`✗ ${title}\n  ${error instanceof CheckError ? error.message : `检查脚本自己出错了：${error.message}`}`);
      await failed(error);
    }
  }
  return result === 'passed';
}

// A running standalone app must leave its signed resources exactly as built.
// Do not expose resource paths (potentially session data) in the UI report.
export function verifyBundle(app, revision, run = execFileSync) {
  if (!revision) return;
  try { run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { stdio: 'pipe', timeout: 120_000 }); }
  catch { throw new CheckError('独立应用的签名或资源封印检查失败，请核对应用包内的文件。'); }
}

function findApp(argument) {
  const candidates = argument ? [resolve(argument)] : [desktopInstallPaths({ projectDir: REPOSITORY, env: { ...process.env } }).primary, '/Applications/Melo.app'];
  const app = candidates.find(path => existsSync(join(path, 'Contents/MacOS/MeloDesktop')));
  if (!app) throw new CheckError(`没有找到装好的 Melo，找过：${candidates.join('、')}。可以在命令后面写上它的位置：npm run check:installed -- 路径/Melo.app`);
  return app;
}

async function main() {
  if (process.platform !== 'darwin') throw new CheckError('这个检查要在 Mac 上运行。');
  const app = findApp(process.argv[2]), binary = join(app, 'Contents/MacOS/MeloDesktop');
  if (!quiet('xcrun', ['--find', 'clang'])) throw new CheckError('需要 Xcode 命令行工具。运行 xcode-select --install 装好后再试。');

  const cleanups = [];
  let cleaning = null;
  const cleanUp = () => cleaning ??= (async () => { for (const step of cleanups.reverse()) await step().catch(error => say(`清理时出错：${error.message}`)); })();
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    process.once(signal, () => { say('\n已中止，正在清理。'); cleanUp().finally(() => process.exit(code)); });
  }
  const temporary = async parent => {
    const directory = await realpath(await mkdtemp(join(parent, 'melo-check-')));
    cleanups.push(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }));
    return directory;
  };

  try {
    say(`检查 ${app}`);
    const revision = quiet('/usr/libexec/PlistBuddy', ['-c', 'Print :MeloReleaseRevision', join(app, 'Contents/Info.plist')]), head = quiet('git', ['rev-parse', 'HEAD']);
    verifyBundle(app, revision);
    if (revision && head && revision !== head) say(`提醒：装好的是 ${revision.slice(0, 8)}，这份代码是 ${head.slice(0, 8)}。版本差得多时，请先更新 Melo 再查。`);
    say('会弹出一个测试用的 Melo 窗口，请先别点它，结束后它会自己关掉。你的聊天、设置和账号都不会用到，正在运行的 Melo 不受影响。\n');

    await rm(EVIDENCE, { recursive: true, force: true });
    const work = await temporary(tmpdir()), driver = buildDriver(binary, work);
    const eyes = [];
    // One part: its own data folder and model. A failed part does not stop the next one.
    async function part(name, answers, steps) {
      const home = join(work, name), model = await startModelFixture(answers);
      cleanups.push(() => model.close());
      await mkdir(home);
      await writeFile(join(home, 'config.json'), JSON.stringify(model.config()));
      let shell;
      const start = async () => { shell = await startShell({ binary, driver, home }); cleanups.push(shell.dispose); return shell; };
      const passed = await runSteps(steps({ start, model, home }), { failed: async error => {
        const directory = join(EVIDENCE, name);
        await mkdir(directory, { recursive: true });
        await writeFile(join(directory, 'error.txt'), [error.stack, ...model.errors.map(cause => `Model: ${cause.message}`)].join('\n\n'));
        await cp(join(home, 'diagnostics'), join(directory, 'diagnostics'), { recursive: true }).catch(() => {});
        const page = await shell?.script('document.body.innerText').catch(() => null);
        if (page) await writeFile(join(directory, 'page.txt'), page);
      } });
      await shell?.dispose();
      return passed;
    }

    say('一、关窗口、重新打开和退出');
    const { hold, answers } = windowModel();
    const windowPassed = await part('window', answers, ({ start, model, home }) => windowSteps({ start, model: Object.assign(model, { hold }), home, look: async shell => {
      eyes.push(await shell.notificationsAllowed()
        ? `右上角或通知中心里，刚才应该来过一条 Melo 通知：“${serverText('runDoneNotification', {}, 'zh-CN')}”。只看，不用点。`
        : '系统还没有允许 Melo 发通知，所以这次不会有通知。先在 Melo 设置里打开通知，再跑一次就能看到。');
      // The notification only comes while the window is away.
      await new Promise(done => setTimeout(done, 3000));
    } }));

    say('\n二、沙箱卡片');
    const support = sandboxSupport(), outside = await temporary(await mkdir(join(REPOSITORY, '.tmp'), { recursive: true }).then(() => join(REPOSITORY, '.tmp')));
    let sandboxPassed = false;
    if (!support.kind) say(`✗ 没有开始：系统沙箱在这里用不了（${support.reason}）。如果这条命令本身跑在另一个沙箱里，请改在“终端”里运行。`);
    else if (policyAllows(commandPolicy({ workspacePath: work, meloHome: work }), outside, 'write')) say('✗ 没有开始：这份代码放在临时文件夹或缓存文件夹里，沙箱本来就允许写。请换个位置再查。');
    else sandboxPassed = await part('sandbox', sandboxModel().answers, ({ start }) => sandboxSteps({ start, target: join(outside, 'result.txt') }));

    say('\n三、要你看一眼');
    for (const line of eyes.length ? eyes : ['通知没有测到，因为前面的步骤没有走完。']) say(`· ${line}`);
    verifyBundle(app, revision);
    if (revision) say('✓ 独立应用启动前与退出后的签名校验均通过。');
    const passed = windowPassed && sandboxPassed;
    say(passed ? '\n全部通过。' : `\n有步骤没通过。细节在 ${EVIDENCE}，把上面的结果发给 Claude 就能接着查。`);
    process.exitCode = passed ? 0 : 1;
  } finally { await cleanUp(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(await realpath(process.argv[1])).href) {
  main().catch(error => { say(error instanceof CheckError ? error.message : `检查脚本自己出错了：${error.stack}`); process.exitCode = 2; });
}
