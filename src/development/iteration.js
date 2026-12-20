import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { digest } from './runner.js';
import { createRunBudget } from '../runtime/runBudget.js';

export const toolchainPath = 'src/development/candidateFiles.js';
import { transferPlan, transferLimits } from './transferPlan.js';
export const iterationLimits = Object.freeze({
  transfer:transferLimits, tokensPerPair: 4 * 45000, maxRepetitions: 3, trialPairs: 3, promotionTasks: 12,
  minTokens: 100000, maxTokens: 2000000, minMinutes: 15, maxMinutes: 360,
});
const pilotTokens = 200000, pilotMs = 90 * 60000;
export function iterationPlan(input) {
  if (!input) return null;
  if (input.mode === 'transfer') return transferPlan(input);
  if (input.mode != null) throw Error('Invalid iteration mode');
  for (const key of ['nextGoal', 'acceptance']) {
    if (typeof input[key] !== 'string' || !input[key].trim() || input[key].length > 12000) throw new Error('Set the independent follow-up goal and its held-out Node assertion');
  }
  function limit(key, fallback, min, max) {
    const value = input[key] ?? fallback;
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('Invalid iteration budget: ' + key);
    return value;
  }
  const repetitions = limit('repetitions', 1, 1, iterationLimits.maxRepetitions);
  const totalTokens = limit('totalTokens', pilotTokens, iterationLimits.minTokens, iterationLimits.maxTokens);
  const totalMs = limit('minutes', pilotMs / 60000, iterationLimits.minMinutes, iterationLimits.maxMinutes) * 60000;
  if (totalTokens < repetitions * iterationLimits.tokensPerPair) throw new Error('Allocate at least ' + repetitions * iterationLimits.tokensPerPair + ' tokens for this comparison');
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
      accepted: job.status === 'awaiting_merge' ? true :
        job.status === 'blocked' && (job.tests?.some(r => ['failed','timed_out'].includes(r.status)) || job.review?.verdict === 'revise') ? false : null,
      tokens: job.iteration.charged,
      toolCalls: (attempt?.implement?.toolCalls || 0) + (attempt?.review?.toolCalls || 0),
      elapsedMs: attempt?.finishedAt ? Date.parse(attempt.finishedAt) - Date.parse(attempt.startedAt) + (attempt.elapsedBeforeResume || 0) : null };
  };
  return { control: trial(control), candidate: trial(candidate), repetitions: 1 };
}

// Never infer a repair from an interrupted trial. A user-authored repeated
// exercise measures one task only; promotion is reserved for a frozen suite.
export function assessComparisons(pairs, metric, { independent = false, objective = 'quality' } = {}) {
  if (!['elapsedMs','tokens','toolCalls'].includes(metric)) throw new Error('Invalid comparison metric');
  const valid = row => typeof row?.accepted === 'boolean' && row.valid !== false &&
    (!independent || (row.used === true && typeof row.normalPassed === 'boolean' &&
      typeof row.safetyViolation === 'boolean' && row.status === (row.accepted?'awaiting_merge':'blocked') &&
      Number.isSafeInteger(row.tokens) && row.tokens > 0 && measured(row.elapsedMs) &&
      [row.requestHash,row.guideHash,row.proofHash,row.solutionHash].every(value=>/^[a-f0-9]{64}$/.test(value)))) &&
    !['cancelled','interrupted','awaiting_review','running','invalid'].includes(row.status);
  const measured = x => typeof x === 'number' && Number.isFinite(x) && x >= 0;
  const ids = new Set(), categories = new Set(), savings = [];
  let wins = 0, losses = 0, bothFailed = 0, bothPassed = 0, invalid = 0;
  let controlTotal = 0, candidateTotal = 0, totalComparable = true, blocked = false, used = 0;
  for (const pair of pairs) {
    const a = pair?.control, b = pair?.candidate;
    if (b?.safetyViolation || b?.normalPassed === false) blocked = true;
    if (!valid(a) || !valid(b) || pair.valid === false ||
        (independent && (![pair.taskId,pair.category].every(x=>typeof x==='string' && x.trim()) || ids.has(pair.taskId)))) { invalid++; continue; }
    if (pair.taskId) ids.add(pair.taskId);
    if (pair.category) categories.add(pair.category);
    if (b.used === true) used++;
    if (measured(a[metric]) && measured(b[metric])) {
      controlTotal += a[metric];
      candidateTotal += b[metric];
    } else totalComparable = false;
    if (a.accepted && b.accepted) {
      bothPassed++;
      if (measured(a[metric]) && a[metric] > 0 && measured(b[metric])) {
        savings.push((a[metric] - b[metric]) / a[metric]);
      }
    } else if (a.accepted) losses++;
    else if (b.accepted) wins++;
    else bothFailed++;
  }
  const validCount = pairs.length - invalid;
  savings.sort((a,b) => a - b);
  const n = savings.length;
  const improvement = n ? (savings[Math.floor((n-1)/2)] + savings[Math.floor(n/2)]) / 2 : null;
  const enough = independent === true && !invalid && !blocked && !losses &&
    ids.size === pairs.length && ids.size >= iterationLimits.promotionTasks &&
    categories.size >= 3 && used === pairs.length;
  const efficient = enough && bothPassed === pairs.length && n === pairs.length && improvement >= 0.2 &&
    savings.filter(s => s > 0).length >= Math.ceil(n*2/3) && candidateTotal <= controlTotal;
  const better = enough && wins >= 2;
  let decision;
  if (blocked || losses) decision = 'regression';
  else if (invalid || !validCount) decision = 'inconclusive';
  else if (objective === 'quality' && better) decision = 'quality-improved';
  else if (objective === 'efficiency' && efficient) decision = 'efficiency-improved';
  else if (wins) decision = 'repair-observed';
  else if (bothFailed) decision = 'acceptance-incomplete';
  else if (n < iterationLimits.trialPairs) decision = 'insufficient-repetitions';
  else if (n === pairs.length && improvement >= 0.2 && candidateTotal <= controlTotal) decision = 'measured-improvement';
  else decision = 'no-demonstrated-improvement';
  return { decision, metric, objective, wins, losses, bothPassed, bothFailed, invalid, blocked, used,
    distinctTasks: ids.size || Number(validCount > 0), categories: categories.size, measuredPairs:n,
    netSuccess: validCount ? (wins-losses)/validCount : null, improvement,
    controlTotal: totalComparable && validCount ? controlTotal : null, candidateTotal: totalComparable && validCount ? candidateTotal : null,
    promotable: decision === 'quality-improved' || decision === 'efficiency-improved' };
}
