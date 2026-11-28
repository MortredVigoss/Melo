import test from 'node:test';
import assert from 'node:assert/strict';
import { checkCommandForm } from './checkCommand.js';
import { bashTool } from './bashTool.js';

// Coding plan 2026-11-28, P0-3: which shell commands count as a project check.

const CHECKS = [
  'npm test', 'npm t', 'npm test -- --files a.js', 'npm run test:unit', 'npm run lint', 'npm run typecheck', 'npm run build',
  'pnpm test', 'pnpm run check', 'yarn build', 'yarn lint', 'bun test', 'node --test a.test.js', 'npx tsc --noEmit', 'npx eslint src',
  'npx vitest run', 'npx prettier --check .', 'pytest', 'pytest -k "a or b"', 'python3 -m pytest tests', 'python -m unittest', 'mypy src',
  'ruff check .', 'go test ./...', 'go vet ./...', 'cargo test', 'cargo clippy', 'swift test', 'swift build', 'xcodebuild -scheme Melo test',
  './gradlew :app:test', 'gradle build', 'mvn -q test', 'make test', 'make lint', 'CI=1 npm test', 'dotnet test', 'deno check main.ts',
];
const NOT_CHECKS = [
  'npm install', 'npm ci', 'npm run dev', 'npm run start', 'npm run test:watch', 'npm test && git push', 'npm test; rm -rf build',
  'npm test | tail', 'npm test > out.txt', 'npx eslint --fix src', 'npx prettier --write .', 'tsc -w', 'jest --watch', 'jest -u',
  'cargo clippy --fix', 'ruff check --fix', 'rm -rf x', 'git status', 'git push', 'npm test -- -u', 'make', 'make install',
  'echo $(npm test)', 'yarn', 'yarn add left-pad', 'python -c "print(1)"', 'python3 script.py', 'mvn deploy', 'xcodebuild archive',
  'curl https://example.com', '', '   ',
];

test('a project check is one run of a known test, build, lint or type-check tool', () => {
  for (const command of CHECKS) assert.equal(checkCommandForm(command), true, command);
});

test('shell syntax, file-rewriting flags, watch modes and anything else are not checks', () => {
  for (const command of NOT_CHECKS) assert.equal(checkCommandForm(command), false, command);
  for (const value of [null, undefined, 42, {}]) assert.equal(checkCommandForm(value), false);
  assert.equal(checkCommandForm(`npm test ${'x'.repeat(2100)}`), false, 'an overlong command is not classified');
});

test('the shell tool reports a check as compute, reads as read, and everything else as unknown', () => {
  assert.equal(bashTool.effectFor({ command: 'npm test' }), 'compute');
  assert.equal(bashTool.checkFor({ command: 'npm test' }), true);
  assert.equal(bashTool.effectFor({ command: 'ls -la' }), 'read');
  assert.equal(bashTool.checkFor({ command: 'ls -la' }), false);
  assert.equal(bashTool.effectFor({ command: 'npm test && git push' }), 'unknown');
  assert.equal(bashTool.effectFor({ command: 'git push' }), 'unknown');
  assert.equal(bashTool.effectFor({}), 'unknown');
});
