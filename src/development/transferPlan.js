export const guidePath = 'src/development/repairGuide.js';
export const transferLimits = Object.freeze({tasks:Object.freeze([1,3,12]),baseTokens:32000,tokensPerPair:12000});

export function transferPlan(input) {
  const { tasks = 1, totalTokens = 200000, minutes = 90, metric = 'tokens', objective = 'quality', parentId } = input;
  if (!transferLimits.tasks.includes(tasks) || !['tokens','elapsedMs'].includes(metric) ||
      !['quality','efficiency'].includes(objective)) throw Error('Invalid transfer comparison');
  if (parentId != null && !/^dev_[a-f0-9-]{36}$/.test(parentId)) throw Error('Invalid predecessor');
  const arms = parentId ? 3 : 2;
  if (!Number.isSafeInteger(totalTokens) || totalTokens < Math.max(100000,transferLimits.baseTokens +
      tasks * arms * transferLimits.tokensPerPair / 2) || totalTokens > 2000000) throw Error('Insufficient or invalid transfer budget');
  if (!Number.isSafeInteger(minutes) || minutes < 15 || minutes > 360) throw Error('Invalid transfer deadline');
  const totalMs = minutes * 60000;
  return { mode:'transfer', role:'initial', tasks, totalTokens, totalMs, metric, objective,
    predecessor:parentId || null, generation:parentId ? 2 : 1, maxAttempts:3, attempts:[], charged:0,
    tokenLimit:transferLimits.baseTokens, timeLimitMs:Math.floor(totalMs / 2),
    armLimit:Math.floor((totalTokens-transferLimits.baseTokens)/(tasks * arms)) };
}
