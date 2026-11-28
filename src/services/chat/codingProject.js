// How a turn in a coding project runs (coding plan 2026-11-28, phase 1).
//
// A coding project is a project chat whose working directory lies in a git repository
// (repositoryGuidance.js). Its turns get the limits the contract already holds for long tasks
// (`loop.deepTask`: 64 rounds, 300 tool calls, 45 minutes) and an input allowance of one million
// tokens, counted with cached input at a tenth (runBudget.js:chargedInputTokens). An Agent whose
// round setting was saved explicitly keeps it. Other chats keep the general limits.

import { AGENT_LOOP_CONTRACT } from '../../runtime/agentLoopContract.js';
import { extendBudget } from '../../runtime/runBudget.js';

const DEEP = AGENT_LOOP_CONTRACT.loop.deepTask;

export const CODING_PROFILE = Object.freeze({
  maxIterations: DEEP.maxIterations,
  maxToolCalls: DEEP.maxToolCalls,
  deadlineMs: DEEP.deadlineMs,
  maxInputTokens: 1_000_000,
});

/** Widens the turn's budget for a coding project. A member's narrowed budget is never widened. */
export function applyCodingBudget(budget) {
  return extendBudget(budget, { deadlineMs: CODING_PROFILE.deadlineMs, maxToolCalls: CODING_PROFILE.maxToolCalls, maxInputTokens: CODING_PROFILE.maxInputTokens });
}

/** The round limit to resolve: the Agent's saved setting, else the coding limit in a coding project. */
export function codingIterations(savedSetting, codingProject) {
  return savedSetting !== undefined && savedSetting !== null ? savedSetting : codingProject ? CODING_PROFILE.maxIterations : undefined;
}

/** How to work on code, for a coding project's prompt. Stable per project, so it stays in the cached prefix. */
export function codingPracticeInstructions(gitRoot) {
  return [
    `This conversation works in a code repository (root: ${gitRoot}). Work like a careful engineer:`,
    '- Read before you change: find the relevant code with grep, glob and file_read, and follow the repository guidance.',
    '- Keep changes minimal and in the existing style. Do not touch unrelated code.',
    '- The repository may hold the user\'s own uncommitted work. Look at git status / git diff before larger edits; never revert, overwrite or discard changes you did not make.',
    '- After editing, run the project\'s checks (tests, build, type check or lint, as the guidance or the package scripts define them) and fix what fails. Running a check again after an edit is expected. Give long builds and test suites a timeout that fits them.',
    '- A long command output shows its beginning and end; read the rest with command_output, or run a narrower command (one test file, one case).',
    '- Do not commit, push, create branches or rewrite git history unless the user asks.',
    '- When done, say which files changed, which checks ran and what they reported, and what you could not verify.',
  ].join('\n');
}
