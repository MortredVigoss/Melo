// Loaded with `node --import` by extract-interpretation-cases.mjs. It wraps the
// rule functions in memory while an existing test runs and writes down the
// sentence a test passed in and what the rules answered. Sources stay as they are.
import { appendFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = process.env.MELO_CASE_OUTPUT;
const TARGETS = {
  'shared/agent/retrieval/requestPolicy.js': ['getRequestNetworkPolicy'],
  'shared/agent/turnAccess.js': ['initialTurnPolicy'],
  'shared/agent/retrieval/intentRouter.js': ['classifyByRules', 'classifyLocalRequest', 'classifyRisk'],
  'shared/agent/retrieval/publicLookupIntent.js': ['publicLookupRequest'],
  'shared/agent/retrieval/continuation.js': ['continuedRequest'],
  'shared/agent/search.js': ['planRequest'],
  'shared/agent/goal.js': ['startGoal'],
  'shared/agent/evidence.js': ['observationLedger'],
  'shared/agent/locale.js': ['detectReplyLanguage'],
  'src/services/chat/imageTask.js': ['inferImageTask'],
};

globalThis.meloRecordCase = (name, args, result) => {
  if (!output) return;
  // Only a direct call from a test, or through the portable entry point, states
  // what that test is about. Calls between the rules themselves are skipped.
  const caller = new Error().stack.split('\n')[3] || '';
  const file = /(?:file:\/\/)?([^\s()]+?\.js):\d+:\d+/.exec(caller)?.[1] || '';
  if (!/\.test\.js$/.test(file) && !file.endsWith('shared/agent/index.js')) return;
  try { appendFileSync(output, JSON.stringify({ name, args, result, file: process.argv.find(arg => arg.endsWith('.test.js'))?.replace(root, '') || file.replace(root, '') }) + '\n'); } catch { /* arguments that are not plain data */ }
};

registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    const path = url.startsWith('file:') ? fileURLToPath(url).replace(root, '').replaceAll('\\', '/') : '';
    if (!TARGETS[path]) return loaded;
    let source = String(loaded.source);
    for (const name of TARGETS[path]) {
      const before = source;
      source = source.replace(`export function ${name}(`, `function recorded_${name}(`);
      if (source === before) throw new Error(`${path} no longer exports function ${name}`);
      source += `\nexport function ${name}(...args) { const result = recorded_${name}(...args); globalThis.meloRecordCase?.(${JSON.stringify(name)}, args, result); return result; }\n`;
    }
    return { ...loaded, source };
  },
});
