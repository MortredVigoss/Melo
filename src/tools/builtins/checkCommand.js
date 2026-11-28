// Commands that only check a project: tests, builds, linters, type checkers.
//
// Running one again after an edit is the normal way of working on code, and a
// check repeats nothing outside the project. The turn's effect ledgers
// (sharedAgentCore.js, turnEffects.js) used to treat `npm test` like any other
// command of unknown effect: after a completion-check correction, or once a
// member had run, a test that had passed could not be run again, and a test
// that had failed twice was refused a third time even when the code had changed
// in between (coding plan 2026-11-28, P0-3). A check is therefore classified as
// `compute`, and its failures are counted per change of the workspace.
//
// This is a classification for those ledgers only, never a permission: such a
// command still goes through the shell tool's approval like any other. It is
// deliberately narrow. The whole command must be one invocation of a known test,
// build, lint or type-check runner, without shell syntax, without the flags
// that make such a tool rewrite files (`--fix`, `--write`) and without a watch
// mode, which never ends.

const SHELL_SYNTAX = /[`$|&;<>(){}\\\n\r]/u;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=\S*$/u;
const NOT_A_CHECK = /^(?:--fix(?:=\S*)?|--fix-dry-run|--write|-w|--watch(?:All)?(?:=\S*)?|--apply(?:-unsafe)?|--unsafe-fixes|--update-?[sS]napshots?|-u)$/u;
// Script names a package manager runs as a check: test, lint, check, typecheck, build, verify, ci, and
// their namespaced forms (`test:unit`, `lint:css`).
const SCRIPT = /^(?:test|tests|check|checks|lint|typecheck|type-check|types|build|verify|ci)(?::(?![\w.-]*(?:watch|dev|serve|start))[\w.-]+)?$/u;
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const NODE_RUNNERS = new Set(['tsc', 'eslint', 'vitest', 'jest', 'mocha', 'ava', 'tap', 'stylelint', 'oxlint']);
const PYTHON_MODULES = new Set(['pytest', 'unittest', 'mypy', 'ruff', 'flake8', 'pylint', 'pyright']);
const PYTHON_TOOLS = new Set(['pytest', 'mypy', 'flake8', 'pylint', 'pyright', 'tox', 'nox']);

function basename(token) {
  const parts = String(token).split('/');
  return parts[parts.length - 1];
}

function words(command) {
  // Quoted arguments stay one word (`pytest -k "a or b"`); quotes cannot hide shell syntax because
  // SHELL_SYNTAX is tested on the whole command first.
  return command.match(/"[^"]*"|'[^']*'|\S+/gu) || [];
}

function packageManagerCheck(head, args) {
  const [sub = '', script = ''] = args;
  if (head === 'npm') {
    if (['test', 't', 'tst'].includes(sub)) return true;
    return ['run', 'run-script'].includes(sub) && SCRIPT.test(script);
  }
  if (sub === 'run') return SCRIPT.test(script);
  if (head === 'bun' && sub === 'test') return true;
  return SCRIPT.test(sub);
}

function runnerCheck(name, args) {
  if (NODE_RUNNERS.has(name)) return name !== 'vitest' || args[0] !== 'watch';
  if (name === 'prettier' || name === 'biome') return args.some(arg => arg === '--check' || arg === 'check' || arg === 'lint' || arg === 'ci');
  if (name === 'node') return args[0] === '--test';
  if (name === 'npx' || name === 'bunx') return args.length > 0 && runnerCheck(basename(args[0]), args.slice(1));
  if (name === 'python' || name === 'python3') return args[0] === '-m' && PYTHON_MODULES.has(args[1] || '');
  if (PYTHON_TOOLS.has(name)) return true;
  if (name === 'ruff') return args[0] === 'check';
  if (name === 'go') return ['test', 'vet', 'build'].includes(args[0]);
  if (name === 'cargo') return ['test', 'check', 'build', 'clippy', 'nextest'].includes(args[0]);
  if (name === 'swift') return ['test', 'build'].includes(args[0]);
  if (name === 'xcodebuild') return !args.some(arg => ['archive', 'install', '-exportArchive'].includes(arg));
  if (name === 'gradle' || name === 'gradlew') return args.length > 0 && args.every(arg => arg.startsWith('-') || /^(?::[\w-]+)*:?(?:test|check|build|lint|assemble\w*|compile\w*)$/u.test(arg));
  if (name === 'mvn' || name === 'mvnw') return args.some(arg => ['test', 'verify', 'package', 'compile'].includes(arg)) && !args.some(arg => ['deploy', 'install', 'release:perform'].includes(arg));
  if (name === 'make') return ['test', 'check', 'lint', 'build', 'ci'].includes(args[0]);
  if (name === 'ctest' || name === 'rspec') return true;
  if (name === 'bundle') return args[0] === 'exec' && (basename(args[1] || '') === 'rspec' || (args[1] === 'rake' && args[2] === 'test'));
  if (name === 'rake') return args[0] === 'test';
  if (name === 'dotnet') return ['test', 'build'].includes(args[0]);
  if (name === 'deno') return ['test', 'check', 'lint'].includes(args[0]);
  return false;
}

/** True when the whole command is one run of a project check (test, build, lint, type check). */
export function checkCommandForm(command) {
  if (typeof command !== 'string' || !command.trim() || command.length > 2000 || SHELL_SYNTAX.test(command)) return false;
  const tokens = words(command.trim());
  while (tokens.length && ASSIGNMENT.test(tokens[0])) tokens.shift();
  if (!tokens.length || tokens.some(token => NOT_A_CHECK.test(token.replace(/^["']|["']$/gu, '')))) return false;
  const [head, ...args] = tokens;
  const name = basename(head);
  if (PACKAGE_MANAGERS.has(name)) return packageManagerCheck(name, args);
  return runnerCheck(name, args);
}
