// The operating system's limits around a command, behind the approval card.
//
// An approved command used to run with every right of the user's account. Inside
// the sandbox it may write only the working folder, temporary folders and the
// caches of common tools, and it may not read the folders that hold keys and
// sign-ins, Melo's own data included. It cannot hand work to a program outside
// either. Everything else (reading, network, starting programs) stays as it was.
//
//   commandPolicy()     which paths, the same on every system
//   sandboxState()      whether commands run inside it now
//   sandboxedCommand()  the program and arguments that start a command inside it:
//                       sandbox-exec on macOS, bwrap on Linux
//   refusedPaths()      whether a finished command failed because of the sandbox
//
// Every command of a conversation or of a task goes through tools/builtins/bashTool.js.
// The fixed project commands of the approval queue (workspaceMutations.js) run inside
// it as well and cannot leave it. Leaving the sandbox takes the user's answer to a card for that
// one run (fileSafetyGate.js: bash_outside_sandbox); a run without the user stops there.
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { execFileSync } from '../runtime/childProcess.js';
import { captureBehavior } from '../runtime/runtimeBehavior.js';
import { CREDENTIAL_DIRS } from './sensitivePaths.js';

/** The real path; for a path that does not exist yet, the real path of its nearest existing parent. */
function real(path) {
  let head = resolve(path), tail = '';
  for (;;) {
    try { return join(realpathSync(head), tail); }
    catch {
      const parent = dirname(head);
      if (parent === head) return resolve(path);
      tail = join(basename(head), tail);
      head = parent;
    }
  }
}
const within = (path, root) => { const way = relative(root, path); return way === '' || (way !== '..' && !way.startsWith('../') && !isAbsolute(way)); };
const unique = paths => [...new Set(paths)];

// ── Which paths ─────────────────────────────────────────────────────────

// Caches and package stores, relative to the user's folder. Only the parts that
// hold downloads and build results: not settings, start scripts or programs.
const CACHES = [
  '.cache', '.npm', '.pnpm-store', '.local/share/pnpm/store', '.yarn/berry', '.bun/install/cache', '.deno', '.node-gyp', '.electron-gyp',
  '.cargo/registry', '.cargo/git', 'go/pkg', '.gradle/caches', '.gradle/daemon', '.gradle/native', '.gradle/notifications', '.gradle/wrapper',
  '.m2/repository', '.ivy2/cache', '.sbt/boot', '.nuget/packages', '.pub-cache/hosted', '.bundle/cache', '.swiftpm/cache', '.android/cache', '.android/build-cache',
];
const MAC_CACHES = [
  'Library/Caches', 'Library/pnpm/store', 'Library/org.swift.swiftpm', 'Library/Developer/Xcode/DerivedData', 'Library/Developer/CoreSimulator', 'Library/Logs',
];
// Variables that move such a cache somewhere else.
const CACHE_VARIABLES = [
  'XDG_CACHE_HOME', 'npm_config_cache', 'NPM_CONFIG_CACHE', 'YARN_CACHE_FOLDER', 'PNPM_STORE_PATH', 'BUN_INSTALL_CACHE_DIR', 'DENO_DIR', 'PIP_CACHE_DIR', 'UV_CACHE_DIR',
  'GOCACHE', 'GOMODCACHE', 'CCACHE_DIR', 'NUGET_PACKAGES', 'PLAYWRIGHT_BROWSERS_PATH', 'ELECTRON_CACHE',
];

// Keys and sign-ins besides sensitivePaths.js, relative to the user's folder.
const SIGN_INS = [
  '.git-credentials', '.config/git/credentials', '.codex', '.claude/.credentials.json', '.claude.json', '.gemini', '.azure', '.oci', '.config/op', '.config/rclone', '.config/hub',
  '.cargo/credentials', '.cargo/credentials.toml', '.gem/credentials', '.m2/settings.xml', '.m2/settings-security.xml', '.gradle/gradle.properties',
  '.terraform.d/credentials.tfrc.json', '.terraformrc', '.vault-token', '.password-store', '.pgpass', '.my.cnf', '.config/configstore', '.huggingface/token', '.cache/huggingface/token',
  '.local/share/keyrings', '.mozilla', '.config/google-chrome', '.config/chromium', '.config/microsoft-edge', '.config/BraveSoftware',
];
const MAC_SIGN_INS = [
  'Library/Safari', 'Library/HTTPStorages', 'Library/Containers/com.apple.Safari', 'Library/Group Containers/2BUA8C4S2C.com.1password',
  ...['Google/Chrome', 'Chromium', 'BraveSoftware', 'Microsoft Edge', 'Firefox', 'Arc', 'Vivaldi', 'com.operasoftware.Opera'].map(name => `Library/Application Support/${name}`),
];
// Parts of Melo's data that a command is told about by name: the user's files and the skills.
const MELO_READABLE = ['desktop/skills', 'desktop/attachments', 'desktop/media/uploads', 'media-cache'];
// Sockets of services that start programs outside the sandbox.
const SERVICE_SOCKETS = ['/var/run/docker.sock', '/run/podman/podman.sock', '/run/containerd/containerd.sock'];

/**
 * `write`   may be written
 * `hidden`  neither read nor written, also inside `write`
 * `reopen`  exceptions inside `hidden`: `[{ path, write }]`
 * All paths are real paths.
 */
export function commandPolicy({ workspacePath, meloHome, env = process.env, home = homedir(), platform = process.platform }) {
  const mac = platform === 'darwin', workspace = real(workspacePath), user = real(home), inHome = path => real(join(home, path));
  const hidden = unique([
    ...CREDENTIAL_DIRS.map(real), ...[...SIGN_INS, ...(mac ? MAC_SIGN_INS : [])].map(inHome),
    ...(env.CODEX_HOME ? [real(env.CODEX_HOME)] : []), real(meloHome),
  ]);
  const temporary = [tmpdir(), '/tmp', '/var/tmp'].map(real);
  // macOS gives every user one folder with the temporary files and, beside them, the compiler caches.
  if (mac) for (const path of [...temporary]) if (/^\/private\/var\/folders\/[^/]+\/[^/]+\/T$/.test(path)) temporary.push(dirname(path));
  const moved = CACHE_VARIABLES.map(name => env[name]).filter(path => path && isAbsolute(path)).map(real);
  // A setting that names a whole home folder or a folder with keys does not open it.
  const caches = [...[...CACHES, ...(mac ? MAC_CACHES : [])].map(inHome), ...moved].filter(path => !within(user, path) && !hidden.some(secret => within(path, secret)));
  const write = unique([workspace, ...temporary.filter(path => !within(user, path)), ...caches]);
  const reopen = [
    ...MELO_READABLE.map(path => ({ path: real(join(meloHome, path)), write: false })),
    ...(hidden.some(path => within(workspace, path)) ? [{ path: workspace, write: true }] : []),
  ];
  return { write, hidden, reopen };
}

const depth = path => path.split('/').length;
// A folder with keys inside a reopened one stays hidden, so it is closed again last.
const closedAgain = policy => policy.hidden.filter(path => policy.reopen.some(entry => path !== entry.path && within(path, entry.path)));

/** What the policy says about one path. The most specific entry inside a hidden folder decides. */
export function policyAllows(policy, path, access) {
  const at = real(path);
  const secret = policy.hidden.filter(root => within(at, root)).sort((a, b) => depth(b) - depth(a))[0];
  if (secret) {
    const open = policy.reopen.filter(entry => within(at, entry.path) && depth(entry.path) > depth(secret));
    return open.some(entry => access === 'read' || entry.write);
  }
  return access === 'read' || within(at, '/dev') || policy.write.some(root => within(at, root));
}

// ── macOS ───────────────────────────────────────────────────────────────

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
// Ways to have a program outside the sandbox do the work, and to reach a hidden
// file under another name. Not every macOS version knows every rule: one that is
// refused is left out (probe below), so that it does not switch off the others.
const MAC_RULES = [
  '(deny lsopen)', '(deny appleevent-send)', '(deny job-creation)', '(deny process-exec (literal "/bin/launchctl"))',
  ...SERVICE_SOCKETS.map(path => `(deny network-outbound (remote unix-socket (path-literal "/private${path}")))`),
];
const MAC_HIDDEN_RULES = ['file-link', 'file-clone'];

function seatbelt(policy, { rules = MAC_RULES, hiddenRules = MAC_HIDDEN_RULES } = {}) {
  const values = [];
  // Paths go in as parameters, so a quote in a folder name cannot end the rule.
  const subpaths = paths => paths.map(path => { values.push(path); return `(subpath (param "P${values.length - 1}"))`; }).join(' ');
  const lines = ['(version 1)', '(allow default)', ...rules, '(deny file-write*)', `(allow file-write* (subpath "/dev") ${subpaths(policy.write)})`];
  if (policy.hidden.length) {
    const paths = subpaths(policy.hidden);
    // Names and sizes stay visible: programs look at every parent folder of the one they work in.
    lines.push(`(deny file-read* file-write* ${paths})`, `(allow file-read-metadata ${paths})`, ...hiddenRules.map(rule => `(deny ${rule} ${paths})`));
    // Moving a parent folder would carry a hidden one to a path that is not hidden.
    const parents = unique(policy.hidden.flatMap(path => { const list = []; for (let at = dirname(path); at !== dirname(at); at = dirname(at)) list.push(at); return list; }))
      .filter(path => policy.write.some(root => within(path, root)));
    if (parents.length) lines.push(`(deny file-write-unlink ${parents.map(path => { values.push(path); return `(literal (param "P${values.length - 1}"))`; }).join(' ')})`);
  }
  for (const { path, write } of policy.reopen) lines.push(`(allow file-read* ${write ? 'file-write* ' : ''}${subpaths([path])})`);
  const again = closedAgain(policy);
  if (again.length) lines.push(`(deny file-read* file-write* ${subpaths(again)})`);
  return [...values.flatMap((value, index) => ['-D', `P${index}=${value}`]), '-p', lines.join('\n')];
}

// ── Linux ───────────────────────────────────────────────────────────────

const findProgram = (name, env) => String(env.PATH || '').split(delimiter).filter(isAbsolute).map(dir => join(dir, name)).find(existsSync) || null;
const isFolder = path => { try { return lstatSync(path).isDirectory(); } catch { return null; } };

function bubblewrap(policy, env) {
  const args = ['--die-with-parent', '--ro-bind', '/', '/', '--dev-bind', '/dev', '/dev'];
  for (const path of policy.write) if (existsSync(path)) args.push('--bind', path, path);
  const folders = [];
  const hide = path => {
    const folder = isFolder(path);
    if (folder === null) return;
    // An empty folder that lets a program pass through to a reopened one; a file that cannot be opened.
    if (folder) { args.push('--perms', '0111', '--tmpfs', path); folders.push(path); }
    else args.push('--ro-bind', '/dev/null', path);
  };
  // Outer folders first, or they would cover the inner ones again.
  for (const path of [...policy.hidden].sort((a, b) => depth(a) - depth(b))) if (!folders.some(root => within(path, root))) hide(path);
  for (const path of unique(SERVICE_SOCKETS.map(real))) hide(path);
  // The session's own services, which start programs and hold passwords.
  if (env.XDG_RUNTIME_DIR && isAbsolute(env.XDG_RUNTIME_DIR)) hide(real(env.XDG_RUNTIME_DIR));
  // Melo's process shows the variables that childEnvironment.js keeps from its commands.
  args.push('--tmpfs', `/proc/${process.pid}`);
  for (const { path, write } of policy.reopen) if (existsSync(path)) args.push(write ? '--bind' : '--ro-bind', path, path);
  for (const path of closedAgain(policy)) hide(path);
  for (const path of folders) args.push('--remount-ro', path);
  return args;
}

// ── Starting a command ──────────────────────────────────────────────────

const RETRY_MS = 30_000;
let found = null;

function tryRun(file, args) {
  try { execFileSync(file, args, { stdio: 'ignore', timeout: 5000 }); return true; }
  catch { return false; }
}
const EMPTY = { write: ['/private/tmp'], hidden: ['/private/tmp/melo-sandbox-probe'], reopen: [] };

function probe(platform, env) {
  if (platform === 'darwin') {
    const works = options => tryRun(SANDBOX_EXEC, [...seatbelt(EMPTY, options), '/usr/bin/true']);
    if (!existsSync(SANDBOX_EXEC)) return { reason: 'missing' };
    if (works()) return { kind: 'sandbox-exec' };
    if (!works({ rules: [], hiddenRules: [] })) return { reason: 'refused' };
    return { kind: 'sandbox-exec', options: {
      rules: MAC_RULES.filter(rule => works({ rules: [rule], hiddenRules: [] })), hiddenRules: MAC_HIDDEN_RULES.filter(rule => works({ rules: [], hiddenRules: [rule] })),
    } };
  }
  if (platform === 'linux') {
    const program = findProgram('bwrap', env);
    if (!program) return { reason: 'missing' };
    return tryRun(program, ['--ro-bind', '/', '/', '--dev-bind', '/dev', '/dev', '--tmpfs', `/proc/${process.pid}`, 'true']) ? { kind: 'bwrap', program } : { reason: 'refused' };
  }
  return { reason: 'unsupported' };
}

/**
 * What this computer offers, tried out once: `{ kind }`, or `{ reason }` when a
 * command would run without a sandbox (`missing`, `refused`, `unsupported`).
 * A failure is tried again later, so one slow moment does not switch it off.
 */
export function sandboxSupport({ platform = process.platform, env = process.env } = {}) {
  if (!found || (!found.value.kind && Date.now() - found.at > RETRY_MS)) found = { at: Date.now(), value: Object.freeze(probe(platform, env)) };
  return found.value;
}

/** `{ file, args, policy }` that starts `program` inside the sandbox. Only where sandboxSupport() names a kind. */
export function sandboxedProgram(program, place) {
  const support = sandboxSupport(), policy = commandPolicy(place);
  return support.kind === 'sandbox-exec'
    ? { file: SANDBOX_EXEC, args: [...seatbelt(policy, support.options), ...program], policy }
    : { file: support.program, args: [...bubblewrap(policy, place.env || process.env), '--', ...program], policy };
}
export const sandboxedCommand = (command, place) => sandboxedProgram(['bash', '-c', command], place);

/** 'on', 'off' when the user switched it off, or 'unavailable' on a computer without one. */
export function sandboxState(config, env = process.env) {
  if (captureBehavior(config || undefined, env).MELO_DISABLE_COMMAND_SANDBOX === '1') return 'off';
  return sandboxSupport().kind ? 'on' : 'unavailable';
}

// ── Was it the sandbox? ─────────────────────────────────────────────────

// The words of the system's own errors for a refused write, and for a hidden
// file: on Linux that one cannot be opened or is not there.
const WRITE_REFUSED = /operation not permitted|read-only file system|\bE(?:PERM|ROFS)\b/i;
const READ_REFUSED = /permission denied|no such file or directory|\bE(?:ACCES|NOENT)\b/i;
const QUOTED = /'([^']+)'|"([^"]+)"|‘([^’]+)’|`([^`']+)'/gu;
const MAX_LINES = 400, MAX_PATHS = 5;
// An error without a path counts only where a command says why it ended.
const LAST_LINES = 15;

const looksLikePath = part => part.length < 1024 && /^(?:\/|\.{1,2}\/|~\/)|^[^\s]+\/[^\s]/u.test(part) && !part.includes('://');
// Quotes and the colons around a path keep one with spaces whole; single words are the last resort.
function pathsIn(line, cwd) {
  const forms = [
    [...line.matchAll(QUOTED)].map(match => match.slice(1).find(Boolean)),
    line.split(/:\s|:$/u),
    line.split(/[\s'"()[\],]+/u).map(word => word.replace(/:$/u, '')),
  ];
  const named = forms.map(parts => parts.map(part => part.trim()).filter(looksLikePath)).find(parts => parts.length) || [];
  return unique(named.map(part => part.startsWith('~/') ? join(homedir(), part.slice(2)) : resolve(cwd, part)));
}

/**
 * The paths a command was refused by this policy, as its own error messages name
 * them. Null when nothing points to the sandbox. An empty list means that the
 * system refused something without saying what.
 */
export function refusedPaths(text, { policy, cwd }) {
  const paths = new Set();
  let unnamed = false;
  const lines = String(text).trimEnd().split('\n').slice(-MAX_LINES);
  for (const [index, line] of lines.entries()) {
    const write = WRITE_REFUSED.test(line);
    if (!write && !READ_REFUSED.test(line)) continue;
    const candidates = pathsIn(line, cwd);
    const refused = candidates.filter(path => !policyAllows(policy, path, 'read') || (write && !policyAllows(policy, path, 'write')));
    // Without an exact error a missing file is only a missing file.
    for (const path of refused) if (write || !policyAllows(policy, path, 'read') && existsSync(path)) paths.add(path);
    if (write && !candidates.length && index >= lines.length - LAST_LINES) unnamed = true;
  }
  return paths.size ? [...paths].slice(0, MAX_PATHS) : unnamed ? [] : null;
}
