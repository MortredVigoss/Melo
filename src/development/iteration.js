import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { digest } from './runner.js';
import { createRunBudget } from '../runtime/runBudget.js';

export const toolchainPath = 'src/development/candidateFiles.js';
const pilotTokens = 200000, pilotMs = 90 * 60000;
export function iterationPlan(input) {
  if (!input) return null;
  for (const key of ['nextGoal', 'acceptance']) {
    if (typeof input[key] !== 'string' || !input[key].trim() || input[key].length > 12000) throw new Error('Set the independent follow-up goal and its held-out Node assertion');
  }
  function limit(key, fallback, min, max) {
    const value = input[key] ?? fallback;
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('Invalid iteration budget: ' + key);
    return value;
  }
  const repetitions = limit('repetitions', 1, 1, 3);
  const totalTokens = limit('totalTokens', pilotTokens, 100000, 2000000);
  const totalMs = limit('minutes', pilotMs / 60000, 15, 360) * 60000;
  if (totalTokens / (4 * repetitions) < 45000) throw new Error('Allocate at least 45000 tokens per comparison trial');
  const metric = input.metric || 'tokens';
  if (!['tokens', 'elapsedMs', 'toolCalls'].includes(metric)) throw new Error('Invalid comparison metric');
  return { repetitions, totalTokens, totalMs, metric, nextGoal: input.nextGoal.trim(), acceptance: input.acceptance, acceptanceHash: digest(input.acceptance), role: 'initial',
    generation: 1, maxAttempts: 3, timeLimitMs: Math.floor(totalMs / 2), tokenLimit: Math.floor(totalTokens / 2), attempts: [], charged: 0 };
}
export function trialPlan(parent, role, driverSha) {
  return { role, generation: role === 'control' ? 1 : 2, parentId: parent.id, driverSha, acceptance: parent.iteration.acceptance,
    acceptanceHash: parent.iteration.acceptanceHash, timeLimitMs: Math.floor(parent.iteration.totalMs / (4 * parent.iteration.repetitions)),
    maxAttempts: 1, tokenLimit: Math.floor(parent.iteration.totalTokens / (4 * parent.iteration.repetitions)), attempts: [], charged: 0 };
}
export function beginAttempt(plan) {
  const spentMs = plan.attempts.reduce((sum, row) => sum + (row.elapsedBeforeResume || 0) + Math.max(0, Date.parse(row.finishedAt || new Date().toISOString()) - Date.parse(row.startedAt)), 0);
  plan.deadlineAt = Date.now() + Math.max(0, plan.timeLimitMs - spentMs);
  if (Date.now() >= plan.deadlineAt || plan.charged >= plan.tokenLimit) throw new Error('Iteration time or token budget exhausted');
  const previous = plan.attempts.at(-1);
  if (previous?.status === 'interrupted' && !previous.resumedAt) {
    previous.resumedAt = new Date().toISOString();
    previous.elapsedBeforeResume = Date.parse(previous.finishedAt) - Date.parse(previous.startedAt);
    previous.startedAt = previous.resumedAt;
    delete previous.finishedAt;
    previous.status = 'implementing';
    return previous;
  }
  if (plan.attempts.length >= plan.maxAttempts) throw new Error('Iteration attempt limit exhausted');
  const row = { number: plan.attempts.length + 1, startedAt: new Date().toISOString(), status: 'implementing' };
  plan.attempts.push(row);
  return row;
}
// Persist each allowance before handing control to a model. A controller crash consumes
// the outstanding allowance, so a restart cannot silently grant the same tokens twice.
export async function withIterationBudget(job, save, phase, invoke) {
  const plan = job.iteration;
  if (!plan) return invoke(undefined);
  const remaining = plan.tokenLimit - plan.charged;
  const allowance = phase === 'implement' ? Math.floor(remaining * 0.70) : remaining;
  if (allowance < 2048 || Date.now() >= plan.deadlineAt) throw new Error('Insufficient iteration budget for ' + phase);
  plan.charged += allowance;
  const row = plan.attempts.at(-1);
  row[phase] = { reserved: allowance };
  await save(job);
  const budget = createRunBudget({ overrides: { maxTotalTokens: allowance, maxInputTokens: allowance, deadlineAt: plan.deadlineAt } });
  try { return await invoke(budget); }
  finally {
    const used = budget.used;
    const tokens = used.inputTokens + (used.outputTokens || 0);
    plan.charged += tokens - allowance;
    row[phase] = { ...used, tokens };
    await save(job);
  }
}

const program = `import {readFile} from 'node:fs/promises';
const data = JSON.parse(await readFile('/workspace/invocation.json','utf8'));
const module = await import('data:text/javascript;base64,' + data.driver);
const result = await module.candidateFileOperation('/workspace/source',data.operation,data.args);
console.log(JSON.stringify(result));`;

// Only the tool implementation evolves in this experiment. The model connection,
// authorization, command runner and verifier stay in the outer controller.
export async function isolatedFileDriver(job, git, execute) {
  const source = await git.privateGit(job, ['show', job.iteration.driverSha + ':' + toolchainPath], { raw: true });
  if (!source || Buffer.byteLength(source) > 128000) throw new Error('Developer tool module is missing or too large at the fixed revision');
  const driver = Buffer.from(source).toString('base64');
  return async (operation, args) => {
    const receipt = await execute(['node', '--input-type=module', '-e', program], { collectChanges: operation !== 'read', input: { driver, operation, args } });
    if (receipt.status !== 'passed') throw new Error('Versioned file tool failed; inspect run ' + receipt.id);
    const log = await readFile(join(job.workspace, '..', 'runs', receipt.id + '.log'), 'utf8');
    if (log.length > 600000) throw new Error('Versioned file tool output too large');
    return JSON.parse(log);
  };
}
export function comparison(control, candidate) {
  const trial = job => {
    const attempt = job.iteration.attempts.at(-1);
    return { id: job.id, driverSha: job.iteration.driverSha, status: job.status,
      accepted: job.status === 'awaiting_merge', tokens: job.iteration.charged,
      toolCalls: (attempt?.implement?.toolCalls || 0) + (attempt?.review?.toolCalls || 0),
      elapsedMs: attempt?.finishedAt ? Date.parse(attempt.finishedAt) - Date.parse(attempt.startedAt) + (attempt.elapsedBeforeResume || 0) : null };
  };
  return { control: trial(control), candidate: trial(candidate), repetitions: 1 };
}

export function assessComparisons(pairs, metric) {
  const median = list => {
    const sorted = [...list].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  };
  if (pairs.some(pair => [pair.control, pair.candidate].some(row => !row.accepted))) return { decision: 'acceptance-incomplete', metric };
  if (pairs.length < 3) return { decision: 'insufficient-repetitions', metric };
  const control = median(pairs.map(p => p.control[metric])), candidate = median(pairs.map(p => p.candidate[metric]));
  const improvement = control > 0 ? (control - candidate) / control : null;
  return { decision: improvement !== null && improvement >= 0.20 ? 'measured-improvement' : 'no-demonstrated-improvement', metric, control, candidate, improvement };
}
