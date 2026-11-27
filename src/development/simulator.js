import { nativeBuilderConfig } from './nativeRelease.js';
import { createReadStream } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { command, requireSuccess } from './process.js';
import { createContainerRunner, digest } from './runner.js';

const defaultReference = fileURLToPath(new URL('../../ios/build-preview/Products/Debug-iphonesimulator/Melo.app', import.meta.url));
const workerFile = new URL('./simulator-worker.py', import.meta.url);
export const simulatorActions = ['prepare', 'status', 'inspect', 'tap', 'swipe', 'type', 'assert', 'screenshot', 'close'];
const safeHost = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value);
export function createSimulatorHost({ env, store, git }) {
  const hostName = async () => env.MELO_DEVELOPMENT_MAC_WORKER || (await nativeBuilderConfig())?.worker;
  const referenceApp = env.MELO_DEVELOPMENT_REFERENCE_APP || defaultReference;
  const hostEnv = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: env.HOME, ...(env.DEVELOPER_DIR ? { DEVELOPER_DIR: env.DEVELOPER_DIR } : {}) };
  const nativeDir = id => join(store.directory(id), 'native');
  return {
    async inventory() {
      const host = await hostName();
      const report = { referenceApp: await access(referenceApp).then(() => referenceApp, () => null), local: process.platform === 'darwin', candidateBuild: safeHost(host), workerConfigured: safeHost(host), workerLocal: host === 'local-sandbox',
        fileOperations: ['list', 'read', 'edit', 'write', 'delete'], isolatedCommand: 'Docker', actions: simulatorActions, runtimes: [], controls: false };
      const imageRunner = createContainerRunner({ env, directory: store.root });
      try {
        report.imageId = await imageRunner.image('melo-development:local');
        report.dependencyLock = (await imageRunner.labels(report.imageId))['melo.lock-sha256'] || null;
      } catch (error) { report.dockerError = error.message; }
      if (report.local) {
        const tools = await Promise.all(['simctl', 'devicectl', 'xcodebuild'].map(async name =>
          [name, (await command('/usr/bin/xcrun', ['--find', name], { env: hostEnv, timeoutMs: 5000 })).code === 0]));
        report.xcodeTools = Object.fromEntries(tools);
        if (report.xcodeTools.devicectl) {
          const devices = await command('/usr/bin/xcrun', ['devicectl', 'list', 'devices', '--quiet', '--timeout', '5', '--json-output', '-'], { env: hostEnv, timeoutMs: 8000 });
          try {
            const rows = JSON.parse(requireSuccess(devices)).result.devices.filter(d => (d.properties?.hardware?.deviceType || d.hardwareProperties?.deviceType) === 'iPhone');
            report.phones = { known: rows.length, connected: rows.filter(d => (d.properties?.connection?.state || d.connectionProperties?.tunnelState) === 'connected').length };
          } catch { report.phones = null; }
        }
        const result = await command('/usr/bin/xcrun', ['simctl', 'list', 'runtimes', '-j'], { env: hostEnv, timeoutMs: 8000 });
        try { report.runtimes = JSON.parse(requireSuccess(result)).runtimes.filter(r => r.isAvailable && r.identifier.includes('.iOS-')).map(r => r.name); }
        catch (error) { report.runtimeError = error.message; }
        report.controls = (await Promise.all([join(hostEnv.HOME, 'Library/Application Support/Melo/DevelopmentTools/AXe-v2.2.0/axe'), '/opt/homebrew/bin/axe', '/usr/local/bin/axe'].map(path => access(path, 1).then(() => true, () => false)))).some(Boolean);
      }
      return report;
    },
    async deviceHub() {
      if (process.platform !== 'darwin') throw new Error('Device Hub requires macOS');
      const developer = requireSuccess(await command('/usr/bin/xcode-select', ['-p'], { env: hostEnv }));
      const candidates = [join(dirname(developer), 'Applications/DeviceHub.app'), join(developer, 'Applications/Simulator.app')];
      for (const app of candidates) {
        if (!await access(app).then(() => true, () => false)) continue;
        requireSuccess(await command('/usr/bin/open', ['-a', app], { env: hostEnv }));
        return { opened: app.split('/').pop() };
      }
      throw new Error('The selected Xcode installation has no Device Hub or Simulator application');
    },
    async bind(id, options) {
      const host = await hostName();
      if (!options || options.mode === 'off') return null;
      if (options.mode === 'worker' && safeHost(host)) return { mode: 'worker', host };
      const reference = options.app || referenceApp;
      if (options.mode !== 'local' || process.platform !== 'darwin' || typeof reference !== 'string' || !isAbsolute(reference) || !reference.endsWith('.app')) {
        throw new Error('Choose a trusted Mac simulator .app, or configure MELO_DEVELOPMENT_MAC_WORKER for candidate builds');
      }
      const app = await realpath(reference);
      if (!(await stat(app)).isDirectory()) throw new Error('Expected a simulator .app directory');
      const dir = nativeDir(id);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      // Freeze the human-selected reference app outside both candidate and runner mounts.
      requireSuccess(await command('/usr/bin/ditto', [app, join(dir, 'reference.app')], { env: hostEnv, timeoutMs: 120000 }));
      return { mode: 'local' };
    },
    async screenshot(id, hash) {
      if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid screenshot receipt');
      const data = await readFile(join(nativeDir(id), hash + '.jpg'));
      if (digest(data) !== hash) throw new Error('Screenshot evidence changed');
      return { dataUrl: 'data:image/jpeg;base64,' + data.toString('base64') };
    },
    async invoke(job, args, signal, onPhase) {
      if (!job.simulator || !simulatorActions.includes(args.action)) throw new Error('Simulator action is unavailable for this job');
      const host = await hostName();
      const remote = job.simulator.mode === 'worker', dir = nativeDir(job.id);
      if (remote && (!safeHost(host) || job.simulator.host !== host)) throw new Error('The configured isolated Mac worker has changed');
      if (!remote && process.platform !== 'darwin') throw new Error('Local simulator requires macOS');
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const temp = await mkdtemp(join(dir, 'request-'));
      const archive = join(temp, 'ios.tar.gz');
      const upload = remote && args.action === 'prepare';
      try {
        let treeSha = null;
        if (upload) {
          treeSha = await git.tree(job);
          await git.privateGit(job, ['archive', '--format=tar.gz', '--output=' + archive, treeSha, '--', 'ios']);
          if ((await stat(archive)).size > 96 * 1024 * 1024) throw new Error('iOS archive exceeds the worker limit');
        }
        const controllerBoot = remote && process.platform === 'darwin' ? requireSuccess(await command('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { env: hostEnv })) : null;
        const request = { localBuild: remote && host === 'local-sandbox', controllerBoot, job: job.id, mode: job.simulator.mode, root: dir, app: join(dir, 'reference.app'), action: args.action, selector: args.selector, text: args.text, points: args.points };
        if (JSON.stringify(request).length > 16000) throw new Error('Simulator input is too long');
        const input = Readable.from((async function* () {
          yield Buffer.from(JSON.stringify(request) + '\n');
          if (upload) yield* createReadStream(archive);
        })());
        let pending = '', updates = Promise.resolve();
        const phase = /^@melo-phase (receiving-source|compiling|creating-simulator|booting|installing-simulator-app|launching)$/;
        const onData = chunk => {
          const lines = (pending + chunk.toString()).split('\n');
          pending = lines.pop().slice(-128);
          for (const line of lines) {
            const match = phase.exec(line.trim());
            if (match && onPhase) { updates = updates.then(() => onPhase(match[1])); updates.catch(() => {}); }
          }
        };
        const options = { input, env: hostEnv, signal, onData, timeoutMs: upload ? 1050000 : args.action === 'prepare' ? 400000 : 100000, maxBytes: 5 * 1024 * 1024 };
        const source = await readFile(workerFile);
        // Only controller-owned Python appears in the remote command. Job inputs travel on stdin.
        const localWorker = remote && host === 'local-sandbox';
        const result = localWorker ? await command('/usr/bin/python3', ['-IB', fileURLToPath(workerFile)], options)
          : remote ? await command('/usr/bin/ssh', ['-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oConnectTimeout=10', '-oForwardAgent=no', '-oForwardX11=no', '-oClearAllForwardings=yes', '-oControlMaster=no', '-oControlPath=none', host,
          `/usr/bin/python3 -I -c "import base64;exec(base64.b64decode('${source.toString('base64')}'))"`], options)
          : await command('/usr/bin/python3', ['-IB', '-c', source.toString('utf8')], options);
        await updates;
        const payload = requireSuccess(result).split('\n').filter(line => !phase.test(line.trim())).join('\n');
        const response = JSON.parse(payload);
        if (args.action === 'screenshot') {
          const bytes = Buffer.from(response.jpeg || '', 'base64');
          if (bytes.length < 4 || bytes.length > 3 * 1024 * 1024 || bytes.readUInt16BE(0) !== 0xffd8) throw new Error('Invalid simulator screenshot');
          const hash = digest(bytes), staged = join(temp, 'screen.jpg');
          await writeFile(staged, bytes, { mode: 0o600 }); await rename(staged, join(dir, hash + '.jpg'));
          return { hash, bytes: bytes.length };
        }
        return { ...response, ...(treeSha ? { treeSha, archiveHash: digest(await readFile(archive)) } : {}) };
      } finally { await rm(temp, { recursive: true, force: true }); }
    },
  };
}
