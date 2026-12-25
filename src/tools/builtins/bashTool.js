import {resolve as resolveWorkspaceCwd} from 'node:path';
import { readOnlyCommand, readOnlyCommandForm } from './readOnlyCommand.js';
import { checkCommandForm } from './checkCommand.js';
import { createCommandLog } from '../commandLog.js';
import {missingWorkspaceResult} from '../workspace.js';
/**
 * Built-in tool: bash
 *
 * Phase 2D + follow-up #1 (2026-05-04): default-deny model.
 *
 *   - **silent allowlist**: a small, explicit set of commands with
 *     no file side-effects and no arbitrary path read — `ls`,
 *     `pwd`, `whoami`, `date`, `git status`, `git log`, `git diff`,
 *     `git branch`, `npm test`, `npm run <script>`, etc. Matched
 *     by exact head + tightly-restricted args. EVERYTHING ELSE
 *     prompts (even if bashRiskParser sees no write/delete risk),
 *     because read-class commands like `cat ~/.ssh/id_rsa` would
 *     otherwise silently exfiltrate sensitive content.
 *   - **hard-reject**: delete-class risks (rm / find -delete /
 *     git clean / etc) → `requestBashOp` throws with a hint to
 *     use `file_delete` for trash-quarantined two-stage approval.
 *   - **nested-shell + substitution**: `bash -c '...'` / `eval '...'`
 *     / `$(...)` / `` `...` `` / `xargs sh -c` are flagged as
 *     `nested_shell` by the parser. They could hide arbitrary
 *     commands (including `rm`), so the gate prompts; if the user
 *     denies, no spawn. We do NOT recursively parse the inner
 *     string (a true bash grammar is huge); the user reads the
 *     full command in the prompt and decides.
 *   - **unparseable**: bashRiskParser surfaces an `unknown` risk
 *     so the gate prompts. "Can't classify ⇒ user decides".
 *
 * `requiresPermission: false` — FileSafetyGate is the only gate;
 * executor's toolId-level prompt would double-prompt with our
 * risk-aware classification.
 */

import { spawn } from '../../runtime/childProcess.js';
import { childEnvironment, withheldVariablesIn } from '../../runtime/childEnvironment.js';
import { realpathSync } from 'node:fs';
import { relative as pathRelative, isAbsolute as pathIsAbsolute } from 'node:path';

import { parseBashRiskyOps } from '../../safety/bashRiskParser.js';
import { requestBashOp } from '../../safety/fileSafetyGate.js';
import { refusedPaths, sandboxedCommand, sandboxSupport } from '../../safety/commandSandbox.js';
import { captureBehavior } from '../../runtime/runtimeBehavior.js';
import { resolveRuntimePaths } from '../../runtime/paths.js';

// Phase 2D follow-up #3 (Codex 🔴, 2026-05-04): unified allowlist
// rule — silent ONLY when (a) every non-position-0 arg is an
// option flag (starts with `-`, or `+` for date format), and
// (b) the cwd is inside workspacePath (no cwdOverride to
// arbitrary dirs like /etc). This kills the entire class of
// "allowlisted command + sensitive path arg" bypasses:
//   ls ~/.ssh                         → arg doesn't start with -
//   git diff --no-index ~/.ssh /tmp   → trailing paths aren't options
//   git log -- some/path              → "--" then "some/path" path
//   ls (cwdOverride: /etc)            → cwd outside workspace
// All fall to the default-deny path → prompt.
//
// Match-fn signature: (head, args) => boolean — only checks
// head + arg-shape, NOT cwd. cwd check is done separately in
// isInAllowlist.

// Phase 2D follow-up #6 (Codex 🔴, 2026-05-04): the silent
// allowlist is collapsed to the absolute minimum — only commands
// whose ENTIRE arg surface is path-free, expansion-free, and
// option-interpretation-free. Removed in this round:
//   - `date`: --file=/abs / --reference=/abs / -r /path read
//     external files via option-embedded paths.
//   - `echo`: shell glob `echo /etc/*` / tilde `echo ~/.ssh/*`
//     expand BEFORE our check sees them, listing external dirs.
//   - `ls`: any arg form risks the same expansion/path-embed.
// Removed earlier: `git` (write/exec via --output / --exec / etc),
// `npm/pnpm/yarn` (package.json scripts are arbitrary shell).
const SILENT_ALLOWLIST = [
  // Truly no-arg, no-side-effect identity probes.
  { match: (h, a) => h === 'pwd' && a.length === 0 },
  { match: (h, a) => h === 'whoami' && a.length === 0 },
  // Phase 2D follow-up #4 (Codex 🔴, 2026-05-04): version probes
  // must be EXACTLY `<bin>` / `<bin> -v` / `<bin> --version`.
  // Any extra arg loads attacker-controlled side effects:
  //   node --require /tmp/evil.js --version  → runs /tmp/evil.js
  //   python -B --version                    → bytecode-disabled but
  //                                            still benign; we still
  //                                            refuse to keep the rule
  //                                            obvious and uniform
  //   ruby -e '...' --version                → runs the -e payload
  // So: args.length 0 OR args === ['-v'] OR args === ['--version'].
  { match: (h, a) => h === 'node' && isVersionProbe(a) },
  { match: (h, a) => /^(python3?|ruby|perl|go|cargo|rustc)$/.test(h) && isVersionProbe(a) },
  // which / type — lookup utilities. Restrict to bare binary names
  // (no slashes, dots, tildes, leading dash) so `which ./malicious`
  // / `which ~/.ssh/foo` go through the prompt.
  { match: (h, a) => h === 'which' && a.length > 0 && a.every(arg => /^[\w-]+$/.test(arg) && !arg.startsWith('-')) },
  { match: (h, a) => h === 'type' && a.length > 0 && a.every(arg => /^[\w-]+$/.test(arg) && !arg.startsWith('-')) },
];

function isVersionProbe(args) {
  if (!Array.isArray(args)) return false;
  // Phase 2D follow-up #10 (Codex 🔴, 2026-05-04): bare interpreter
  // (`python` / `node` with no args) is NOT a version probe — it
  // drops into a REPL or reads stdin. The latter is a generic code-
  // execution attack vector when stdin can be supplied. Only the
  // explicit `-v` / `-V` / `--version` flags are version probes.
  if (args.length === 1 && (args[0] === '-v' || args[0] === '-V' || args[0] === '--version')) return true;
  return false;
}

// Phase 2D follow-up #4 (Codex 🔴, 2026-05-04): cwd safety must
// realpath BOTH workspacePath and cwd, then use path.relative to
// detect any `..` (lexical escape) or symlink-resolved escape.
// String prefix is unsafe — `$WS/../sibling` and a symlink at
// `$WS/link → /elsewhere` both pass a bare prefix check.
function cwdInsideWorkspace(cwd, workspacePath) {
  if (!workspacePath || typeof workspacePath !== 'string') return false;
  if (!cwd || typeof cwd !== 'string') return false;
  if (!pathIsAbsolute(workspacePath) || !pathIsAbsolute(cwd)) return false;
  let realWs;
  let realCwd;
  try {
    realWs = realpathSync(workspacePath);
    realCwd = realpathSync(cwd);
  } catch {
    // realpath fails (missing dir, EACCES) → treat as outside.
    return false;
  }
  if (realWs === realCwd) return true;
  const rel = pathRelative(realWs, realCwd);
  // `..` (lexical/real escape) or absolute (different volume) → outside.
  if (!rel || rel === '' || rel.startsWith('..') || pathIsAbsolute(rel)) return false;
  return true;
}

function isInAllowlist(command, cwd, workspacePath) {
  // Phase 2D follow-up #3: cwd MUST be inside workspacePath. An
  // explicit `cwdOverride` to /etc / ~ / etc lets allowlisted
  // commands run in a sensitive directory and silently leak its
  // contents (e.g. `ls` in /etc reveals system file names).
  if (!cwdInsideWorkspace(cwd, workspacePath)) return false;
  // Reject any shell metachars / quotes at the surface — these
  // could affect dispatch (pipes, redirects, substitution) or
  // hide arbitrary content the parser sees through.
  if (/[`$|&;<>(){}]/.test(command)) return false;
  if (/['"\\]/.test(command)) return false;
  const parts = command.trim().split(/\s+/);
  const head = parts[0];
  const args = parts.slice(1);
  for (const entry of SILENT_ALLOWLIST) {
    try {
      if (entry.match(head, args)) return true;
    } catch { /* match fn error → not allowlisted */ }
  }
  return false;
}

// Time limits (coding plan 2026-11-28, P0-2). Every tool used to stop at the executor's general
// 60 s, and the 120 s this schema offered was never reached: a build or a test suite of a few
// minutes could not finish. A command now runs for 2 minutes unless it asks for more, at most 10.
// The executor's own limit for this tool sits above the longest command, so the command's timer
// fires first and its output so far is returned.
export const DEFAULT_TIMEOUT_MS = 120_000;
export const MAX_TIMEOUT_MS = 600_000;

// What is kept of each stream: the beginning and the end. The model used to get the first 8,000
// characters only, and a test run reports its failures and its summary at the end.
const HEAD_KEEP = 64 * 1024;
const TAIL_KEEP = 192 * 1024;
// `meta.stdout` / `meta.stderr` keep their earlier meaning, the first 50,000 characters
// (shellWebObservation reads a fetched page from there).
const META_STREAM_CHARS = 50_000;
// Room for the result the model reads, inside the 8,000 characters a tool result may take.
const MODEL_OUTPUT_CHARS = 7_800;

function createStreamCapture() {
  let head = '', tail = '', total = 0, lines = 0;
  return {
    get total() { return total; },
    push(text) {
      total += text.length;
      for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1)) lines += 1;
      if (head.length < HEAD_KEEP) {
        const room = HEAD_KEEP - head.length;
        head += text.slice(0, room);
        text = text.slice(room);
      }
      if (text) {
        tail += text;
        if (tail.length > TAIL_KEEP * 2) tail = tail.slice(-TAIL_KEEP);
      }
    },
    snapshot() {
      if (tail.length > TAIL_KEEP) tail = tail.slice(-TAIL_KEEP);
      return { head, tail, total, lines: lines + (total && !(tail || head).endsWith('\n') ? 1 : 0), omitted: total - head.length - tail.length };
    },
  };
}

// The beginning (a quarter of the room) and the end (the rest) of one stream, cut at line breaks.
function fitStream(snap, room) {
  const known = snap.omitted === 0 ? (snap.head + snap.tail).trimEnd() : null;
  if (known !== null && known.length <= room) return { text: known, cut: false };
  const headRoom = Math.floor(room * 0.25);
  const tailRoom = Math.max(0, room - headRoom - 60);
  let head = (known ?? snap.head).slice(0, headRoom);
  const headEnd = head.lastIndexOf('\n');
  if (headEnd >= headRoom / 2) head = head.slice(0, headEnd + 1);
  let tail = (known ?? snap.tail.trimEnd()).slice(-tailRoom);
  const tailStart = tail.indexOf('\n');
  if (tailStart >= 0 && tailStart < tailRoom / 2) tail = tail.slice(tailStart + 1);
  const hidden = Math.max(0, snap.total - head.length - tail.length);
  return { text: `${head.replace(/\n?$/u, '\n')}[… ${hidden.toLocaleString('en-US')} characters not shown …]\n${tail}`, cut: true };
}

// Shares the room between the streams: one that needs less than its share leaves the rest to the other.
function shareRoom(needs, room) {
  const shares = needs.map(() => 0);
  let open = needs.map((need, index) => index).filter(index => needs[index] > 0);
  let left = room;
  while (open.length) {
    const share = Math.floor(left / open.length);
    const small = open.filter(index => needs[index] <= share);
    if (!small.length) { for (const index of open) shares[index] = share; break; }
    for (const index of small) { shares[index] = needs[index]; left -= needs[index]; }
    open = open.filter(index => !small.includes(index));
  }
  return shares;
}

/** The result text the model reads: each stream's beginning and end, and what happened to the command. */
export function formatCommandOutput({ streams, ok, exitCode, sigName = null, stopCode = null, seconds = 0, timeoutMs = DEFAULT_TIMEOUT_MS, log = null, withheld = [], sandboxNote = '' }) {
  const notes = [];
  if (stopCode === 'TIMEOUT') notes.push(`Timed out after ${Math.round(timeoutMs / 1000)} s; the command was stopped. For a longer run pass a larger timeout (at most ${MAX_TIMEOUT_MS} ms), or narrow the command.`);
  else if (stopCode === 'STOPPED_BY_USER') notes.push(`The user stopped this command after ${seconds} s. Decide what to do next; do not simply run it again.`);
  else if (stopCode) notes.push('The command was cancelled.');
  else if (sigName) notes.push(`killed by signal: ${sigName}`);
  if (withheld.length) notes.push(`Melo does not pass on variables that look like secrets, so this command did not get: ${withheld.join(', ')}. The user can allow a variable by name in Settings (Customize, Advanced, Runtime behavior).`);
  if (sandboxNote) notes.push(sandboxNote);
  const present = streams.filter(([, snap]) => snap.total > 0);
  if (!present.length) {
    const status = ok ? '(no output)' : !stopCode && !sigName && exitCode !== null ? `exited with code ${exitCode}` : '(no output)';
    return [status, ...notes].join('\n\n');
  }
  if (!ok && !stopCode && !sigName && exitCode !== null) notes.push(`exit code: ${exitCode}`);
  const reserve = notes.join('\n').length + 360 + present.length * 12;
  const needs = present.map(([, snap]) => snap.omitted === 0 ? (snap.head + snap.tail).trimEnd().length : Number.MAX_SAFE_INTEGER);
  const shares = shareRoom(needs, Math.max(1200, MODEL_OUTPUT_CHARS - reserve));
  let cut = false;
  const parts = present.map(([name, snap], index) => {
    const fitted = fitStream(snap, shares[index]);
    cut ||= fitted.cut;
    return `${name}:\n${fitted.text}`;
  });
  if (cut) {
    const sizes = present.map(([name, snap]) => `${name} ${snap.lines.toLocaleString('en-US')} lines`).join(', ');
    notes.push(log
      ? `Output shortened to its beginning and end (${sizes}). Read any part of the full output with the command_output tool, id "${log.id}"${log.capped ? '; the saved output stops at 32 MB' : ''}.`
      : `Output shortened to its beginning and end (${sizes}); the full output could not be saved.`);
  }
  return [...parts, ...notes].join('\n\n');
}

export const bashTool = {
  id: 'bash',
  name: 'Bash',
  description:
    'Run a command in a fresh workspace shell without stdin. Returns stdout, stderr and exit status. ' +
    'For long output use command_output with the returned log ID. Commands outside the safe list need approval. ' +
    'Use file_delete for deletions (trash and two-stage approval). ' +
    'Commands run in a system sandbox: they can write only the workspace, temporary folders and tool caches, cannot read folders with keys or sign-ins, and cannot open or control other applications.',
  category: 'system',
  // Turn-effect ledger hint only, never a permission: the two read-only forms
  // the tool serves itself (ls / cat <path>) may repeat within a turn.
  // A project check (tests, build, lint, type check: checkCommand.js) is `compute`: running it again
  // after an edit is expected and repeats nothing outside the project.
  effectFor: args => readOnlyCommandForm(args?.command) ? 'read' : checkCommandForm(args?.command) ? 'compute' : 'unknown',
  // The repeat-failure guard counts a check's failures per change of the workspace (sharedAgentCore.js).
  checkFor: args => checkCommandForm(args?.command),
  // Above the longest command: the command's own timer stops it first and returns its output so far.
  timeout: MAX_TIMEOUT_MS + 30_000,
  // FileSafetyGate.requestBashOp owns the path-level approval; toolId
  // level prompt would double-prompt for any risky bash. Silent for
  // zero-risk commands (ls / git status / etc) — exactly the contract
  // Phase 2B read tools follow.
  requiresPermission: false,
  isConcurrencySafe: false,
  observesOwnLifecycle: true,
  // Self-description (tools/tool.js); see that file for the fallback tables.
  capability: 'runCommands',
  needsWorkspace: true,
  uiModule: 'tools',
  inputKeys: ['command', 'cwd'],
  parametersSchema: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description: 'The shell command to run.',
      },
      timeout: {
        type: 'number',
        description: 'Timeout in milliseconds (default: 120000, max: 600000).',
      },
      cwd: {
        type: 'string',
        description: 'Working directory override (absolute path). Defaults to workspace root.',
      },
      outside_sandbox: {
        type: 'boolean',
        description: 'Ask the user to let this one run go outside the sandbox. Only for a command that cannot work inside it. Defaults to false.',
      },
    },
    required: ['command'],
  },
  examples: [
    { command: 'ls -la' },
    { command: 'npm test' },
    { command: 'git status' },
  ],

  /**
   * @param {{ command: string, timeout?: number, cwd?: string }} args
   * @param {import('../tool.js').ToolRunContext} context
   * @returns {Promise<import('../tool.js').ToolResult>}
   */
  async run(args, context = {}) {
    const { command, timeout = DEFAULT_TIMEOUT_MS, cwd: cwdOverride, outside_sandbox: wantsOutside } = args;
    const { workspacePath, onOutput, signal, sseEmitter, chatId } = context;
    const missingWorkspace = missingWorkspaceResult(workspacePath);
    if (missingWorkspace) return missingWorkspace;

    // Captured before the first await, like every environment value (standard §4.8).
    const meloEnv = { ...process.env };
    const childEnv = childEnvironment({}, { env: meloEnv });
    const meloHome = context.meloHome || resolveRuntimePaths({ env: meloEnv }).home;
    const sandboxWanted = captureBehavior(context.config || undefined, meloEnv).MELO_DISABLE_COMMAND_SANDBOX !== '1';

    if (typeof command !== 'string' || !command.trim()) {
      return { ok: false, output: 'command must be a non-empty string.', error: 'INVALID_ARGS', meta: { executionStarted: false } };
    }

    // Phase 2D + follow-up #1 (2026-05-04, post-Codex 🔴): default-
    // deny — only commands explicitly on the silent-allowlist run
    // without a prompt. Read-class commands like `cat ~/.ssh/...`
    // would otherwise silently exfiltrate sensitive content via
    // stdout, and nested-shell escapes (`bash -c 'rm -rf x'` /
    // `eval ...` / `$(...)`) would slip past the parser's top-level
    // delete-class detection. So:
    //   1. parse risks (delete → hard-reject; nested_shell → prompt;
    //      write/append/in_place_edit/move/etc → prompt)
    //   2. if NO risks AND command is on the allowlist → silent
    //   3. otherwise → prompt (even if no risks — read-class lives here)
    const parsed = parseBashRiskyOps(command);
    const risks = parsed.risks;
    // Pre-compute cwd here so isInAllowlist can validate it sits
    // inside workspacePath (Phase 2D follow-up #3).
    const effectiveCwd = cwdOverride ? resolveWorkspaceCwd(workspacePath, cwdOverride) : workspacePath;
    signal?.throwIfAborted();
    const readResult = risks.length === 0 ? await readOnlyCommand(command, effectiveCwd, context) : null;
    if (readResult) return readResult;
    const sandbox = !sandboxWanted ? 'off' : sandboxSupport().kind ? 'on' : 'unavailable';
    // Asked for in advance: one card covers the command and leaving the sandbox.
    const outsideFirst = sandbox === 'on' && wantsOutside === true;
    const allowlisted = !outsideFirst && risks.length === 0 && isInAllowlist(command, effectiveCwd, workspacePath);
    let realCwd = null;
    try { realCwd = realpathSync(effectiveCwd); } catch { /* might not exist */ }
    // Phase 2D follow-up #6: pass cwd info to the gate so the UI
    // can show realpath + workspace-membership state.
    const question = () => ({
      command, chatId, sseEmitter, signal, workspacePath, effectiveCwd, realCwd, sandbox,
      // Synthesize an `unknown` risk for empty risks so requestBashOp
      // still fires the prompt (it short-circuits when risks is empty).
      risks: risks.length > 0 ? risks : [{ kind: 'unknown', pattern: '(default-deny — command not on silent allowlist)', confidence: 'low' }],
      cwdInsideWorkspace: cwdInsideWorkspace(effectiveCwd, workspacePath),
    });

    if (!allowlisted) {
      try {
        context.onExecutionState?.('waiting');
        await requestBashOp({ ...question(), ...(outsideFirst ? { outsideSandbox: { ran: false } } : {}) });
      } catch (err) {
        return {
          ok: false,
          output: err.message,
          error: err.code === 'FILE_SAFETY_DENIED' ? 'DENIED' : 'GATE_ERROR',
          meta: { executionStarted: false, denied: err.code === 'FILE_SAFETY_DENIED', risks: question().risks },
        };
      }
    }

    const clampedTimeout = Math.min(Math.max(Number(timeout) || DEFAULT_TIMEOUT_MS, 1000), MAX_TIMEOUT_MS);
    const cwd = effectiveCwd;
    if (signal?.aborted) return { ok: false, output: 'Command aborted.', error: 'ABORTED', meta: { executionStarted: false } };
    const place = { command, cwd, childEnv, meloEnv, context, timeoutMs: clampedTimeout };
    if (sandbox !== 'on' || outsideFirst) return runShell({ ...place, launch: { file: 'bash', args: ['-c', command] } });

    const launch = sandboxedCommand(command, { workspacePath, meloHome, env: meloEnv });
    let refused = null;
    const result = await runShell({ ...place, launch, explain: (text, ok) => {
      const paths = refusedPaths(text, { policy: launch.policy, cwd: realCwd || cwd });
      if (!paths || (ok && !paths.length)) return '';
      refused = { paths, ok };
      return `The sandbox refused part of this command${paths.length ? `: ${paths.join(', ')}` : ''}.${ok ? ' If the task needs that part, run the command again with outside_sandbox, and the user is asked.' : ''}`;
    } });
    // A command that went on and succeeded is not run a second time by itself.
    if (!refused || refused.ok || signal?.aborted) return result;

    try {
      context.onExecutionState?.('waiting');
      await requestBashOp({ ...question(), outsideSandbox: { ran: true, paths: refused.paths } });
    } catch (error) {
      return { ...result, error: 'SANDBOX_REFUSED', code: 'SANDBOX_REFUSED', output: `${result.output}\n\n${error.message} Do not try to reach the same place another way.`,
        meta: { ...result.meta, sandboxRefused: true, denied: true } };
    }
    if (signal?.aborted) return result;
    // Both runs together stay below the executor's limit for this tool.
    const left = Math.max(1000, Math.min(clampedTimeout, MAX_TIMEOUT_MS - (result.meta?.durationMs || 0)));
    return runShell({ ...place, timeoutMs: left, launch: { file: 'bash', args: ['-c', command] },
      explain: () => 'The user allowed this one run outside the sandbox; it started again from the beginning.' });
  },
};

// Starts one shell command and returns its result. `launch` is the program that
// runs it, `explain(text, ok)` a line about the sandbox for the model.
function runShell({ launch, command, cwd, childEnv, meloEnv, context, timeoutMs: clampedTimeout, explain = () => '' }) {
  const { onOutput, signal, chatId } = context;
  context.onExecutionState?.('running');
  const startedAt = Date.now();
  // The full output is kept only when the model's window cannot hold it (commandLog.js).
  const log = context.meloHome ? createCommandLog({ home: context.meloHome, chatId }) : null;

  return new Promise((resolve) => {
    const out = createStreamCapture();
    const err = createStreamCapture();
    let received = '', logging = false;
    let finished = false;
    let stopped = false;
    let stopCode = null;
    let forceTimer;

    const proc = spawn(launch.file, launch.args, {
      cwd,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    const killGroup = sig => {
      try {
        if (process.platform !== 'win32' && proc.pid) process.kill(-proc.pid, sig);
        else proc.kill(sig);
      } catch { /* the owned process group already exited */ }
    };
    const stop = code => {
      if (finished || stopped) return;
      stopped = true;
      stopCode = code;
      killGroup('SIGTERM');
      forceTimer = setTimeout(() => killGroup('SIGKILL'), 2000);
      forceTimer.unref?.();
    };
    // The executor names the reason: the user stopped this one command, or the turn ended.
    const onAbort = () => stop(signal?.reason?.code === 'STOPPED_BY_USER' ? 'STOPPED_BY_USER' : 'ABORTED');
    const killTimer = setTimeout(() => stop('TIMEOUT'), clampedTimeout);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();

    const receive = (capture, text) => {
      if (!stopped && typeof onOutput === 'function') onOutput(text, capture === out ? 'stdout' : 'stderr');
      capture.push(text);
      if (!log) return;
      if (logging) { log.append(text); return; }
      received += text;
      if (out.total + err.total > MODEL_OUTPUT_CHARS) { logging = true; log.start(received); received = ''; }
    };
    // Decoded per stream, so a character split between two reads stays whole.
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', text => receive(out, text));
    proc.stderr.on('data', text => receive(err, text));

    proc.on('close', (code, sigName) => {
      if (stopped) killGroup('SIGKILL');
      finished = true;
      clearTimeout(forceTimer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);

      const exitCode = sigName ? null : (code ?? 1);
      const ok = !stopped && exitCode === 0;
      const resultCode = ok ? undefined : stopped ? stopCode : sigName ? 'KILLED_BY_SIGNAL' : 'EXIT_NONZERO';
      const settle = async () => {
        await log?.close();
        const stdoutSnap = out.snapshot(), stderrSnap = err.snapshot();
        const saved = logging && log?.available ? log : null;
        const withheld = withheldVariablesIn([command, stdoutSnap.head, stdoutSnap.tail, stderrSnap.head, stderrSnap.tail].join('\n'), childEnv, meloEnv);
        resolve({
          ok,
          output: formatCommandOutput({ streams: [['stdout', stdoutSnap], ['stderr', stderrSnap]], ok, exitCode, sigName: stopped ? null : sigName,
            stopCode, seconds: Math.round((Date.now() - startedAt) / 1000), timeoutMs: clampedTimeout, log: saved, withheld,
            sandboxNote: stopped ? '' : explain([ok ? '' : `${stdoutSnap.head}${stdoutSnap.tail}`, stderrSnap.head, stderrSnap.tail].join('\n'), ok) }),
          ...(resultCode ? { error: resultCode, code: resultCode } : {}),
          meta: {
            exitCode,
            stdout: stdoutSnap.head.slice(0, META_STREAM_CHARS),
            stderr: stderrSnap.head.slice(0, META_STREAM_CHARS),
            stdoutTruncated: stdoutSnap.total > META_STREAM_CHARS,
            stderrTruncated: stderrSnap.total > META_STREAM_CHARS,
            aborted: stopped && stopCode !== 'TIMEOUT',
            ...(stopCode === 'TIMEOUT' ? { timedOut: true } : {}),
            ...(stopCode === 'STOPPED_BY_USER' ? { stoppedByUser: true } : {}),
            durationMs: Date.now() - startedAt,
            ...(saved ? { outputLog: { id: saved.id, characters: stdoutSnap.total + stderrSnap.total, capped: saved.capped } } : {}),
          },
        });
      };
      settle().catch(error => resolve({ ok: false, output: `The command finished but its result could not be prepared: ${error.message}`, error: 'TOOL_FAILED', meta: { exitCode } }));
    });

    proc.on('error', (error) => {
      finished = true;
      clearTimeout(forceTimer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
      log?.close().catch(() => {});
      resolve({
        ok: false,
        output: `Failed to spawn process: ${error.message}`,
        error: error.message,
        meta: { executionStarted: false, exitCode: null, stdout: '', stderr: '' },
      });
    });
  });
}
