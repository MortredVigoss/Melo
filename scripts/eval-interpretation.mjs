#!/usr/bin/env node
// Score a reader of user intent against bench/interpretation.
//   node scripts/eval-interpretation.mjs                      the current rules, offline
//   node scripts/eval-interpretation.mjs --live [--model id]  the saved connection, one request per case
//   node scripts/eval-interpretation.mjs --replies file       replies saved earlier with --save, offline
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_LOOP_CONTRACT } from '../src/runtime/agentLoopContract.js';
import { interpretationRequest } from '../shared/agent/interpretation/request.js';
import { parseInterpretation } from '../shared/agent/interpretation/parse.js';
import { interpretationView, rulesView } from '../src/services/chat/interpretation/rulesView.js';

const root = fileURLToPath(new URL('../', import.meta.url));
export const DATASETS = ['bench/interpretation/cases.jsonl', 'bench/interpretation/paraphrases.jsonl'];
const flatten = view => Object.fromEntries(Object.entries(view).flatMap(([family, fields]) => Object.entries(fields).map(([field, value]) => [family + '.' + field, value])));
const turnOf = row => ({ text: row.text, messages: [...(row.previous || []), row.text].map(content => ({ role: 'user', content })),
  attachments: { current: row.hasInputImage ? ['image'] : [], previous: row.hasPreviousImage ? ['image'] : [] } });
const casesHash = rows => createHash('sha256').update(JSON.stringify(rows)).digest('hex');
const ratio = (part, whole) => whole ? part / whole : null;

export async function loadCases(paths = DATASETS) {
  const rows = [];
  for (const path of paths) for (const line of (await readFile(resolve(root, path), 'utf8')).split('\n').filter(Boolean)) rows.push({ ...JSON.parse(line), dataset: path.split('/').at(-1) });
  return rows;
}
export const readByRules = row => flatten(rulesView(turnOf(row)));
/** An unreadable reply yields no fields; every expectation of that case then counts as missed. */
export function readReply(row, reply) {
  const parsed = parseInterpretation(reply, turnOf(row));
  return parsed.ok ? flatten(interpretationView(parsed.value)) : {};
}

export function score(rows, answers) {
  const fields = {};
  rows.forEach((row, index) => {
    for (const [field, expected] of Object.entries(row.expect)) {
      const entry = fields[field] ||= { cases: 0, right: 0, positives: 0, foundTrue: 0, reportedTrue: 0, misses: [] };
      const actual = answers[index][field];
      entry.cases += 1;
      if (actual === expected) entry.right += 1; else entry.misses.push(index);
      if (expected === true) { entry.positives += 1; if (actual === true) entry.foundTrue += 1; }
      if (actual === true) entry.reportedTrue += 1;
    }
  });
  return Object.fromEntries(Object.entries(fields).map(([field, entry]) => [field, { cases: entry.cases, positives: entry.positives, accuracy: ratio(entry.right, entry.cases),
    recall: ratio(entry.foundTrue, entry.positives), precision: ratio(entry.foundTrue, entry.reportedTrue), misses: entry.misses }]));
}

// Absolute conditions, met on every dataset separately. Parity alone would
// pass a reader that finds nothing wherever the rules find nothing either, and
// a pooled score would hide other languages behind the many cases of the rules.
export const CONDITIONS = Object.freeze({
  restrictions: { recall: 0.98, precision: 0.9 },   // a missed limit is the dangerous mistake
  authorization: { recall: 0.8, precision: 1 },     // an invented authorization is; a missed one asks the user
  delivery: { recall: 0.8, precision: 0.98 },
  default: { accuracy: 0.95 },
});
const MIN_CASES = 5;
// A field nobody measured cannot be ready, so the fields are listed instead of
// taken from the cases. Yes-or-no fields need enough cases of both kinds.
export const MEASURED = Object.freeze({
  intent: ['taskType', 'risk', 'replyLanguage'],
  routing: ['needsCurrentData'],
  restrictions: ['noTools', 'noLocalTools', 'noNetwork', 'noSearch', 'contextOnly'],
  authorization: ['operateDevice', 'generateMedia'],
  continuation: ['continuesPrevious', 'refersToPreviousAttachment'],
  delivery: ['write', 'edit', 'delete', 'move'],
});

/** `scores` holds one score() result per dataset. */
export function gates(scores) {
  return Object.fromEntries(AGENT_LOOP_CONTRACT.interpretation.families.map(family => {
    const need = CONDITIONS[family] || CONDITIONS.default;
    return [family, (MEASURED[family] || []).length > 0 && MEASURED[family].every(field => {
      const entries = scores.map(fields => fields[family + '.' + field]).filter(Boolean), sum = name => entries.reduce((total, entry) => total + entry[name], 0);
      // The last dataset holds the other languages. A field it does not cover is a gap, not a pass.
      if (!scores.at(-1)[family + '.' + field]) return false;
      const positives = sum('positives'), negatives = sum('cases') - positives;
      if (family === 'intent' ? sum('cases') < MIN_CASES : Math.min(positives, negatives) < MIN_CASES) return false;
      if (need.accuracy) return entries.every(entry => entry.accuracy >= need.accuracy);
      return entries.every(entry => (entry.recall ?? 1) >= need.recall && (entry.precision ?? 1) >= need.precision);
    })];
  }));
}

async function liveReplies(rows, { model, concurrency = 4 }) {
  const [{ getResolvedConfig }, { createOpenAICompatibleReply }, { interpreterModel }, { modelReplyText }] = await Promise.all([
    import('../src/config.js'), import('../src/openai.js'), import('../src/services/chat/interpretation/turnInterpretation.js'), import('../src/tools/functionCalling.js')]);
  const config = await getResolvedConfig();
  const connection = { authMode: config.authMode, apiProtocol: config.apiProtocol, apiKey: config.apiKey, baseUrl: config.baseUrl, model: config.model };
  const chosen = model || interpreterModel({ config, env: process.env, connection });
  const replies = Array(rows.length).fill('');
  let next = 0, failed = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < rows.length) {
      const index = next++, request = interpretationRequest(turnOf(rows[index]));
      try {
        replies[index] = modelReplyText(await createOpenAICompatibleReply({ ...connection, ...request, model: chosen,
          purpose: 'interpretation', providerProfile: 'fast', nativeWebSearchEnabled: false, nativeImageGenerationEnabled: false }));
      } catch (error) { failed += 1; console.error(`case ${index + 1}: ${error.message}`); }
    }
  }));
  return { model: chosen, failed, cases: casesHash(rows), replies };
}

const percent = value => value === null ? '–' : (value * 100).toFixed(1) + '%';
async function main(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--live') options.live = true;
    else if (['--model', '--replies', '--save', '--out'].includes(args[index]) && args[index + 1] && !args[index + 1].startsWith('--')) options[args[index].slice(2)] = args[++index];
    else throw new Error('Usage: eval-interpretation.mjs [--live [--model id] [--save file] | --replies file] [--out file]');
  }
  if (options.live && options.replies) throw new Error('Choose either --live or --replies.');
  const rows = await loadCases();
  const run = options.live ? await liveReplies(rows, options) : options.replies ? JSON.parse(await readFile(options.replies, 'utf8')) : null;
  if (run && (run.cases !== casesHash(rows) || run.replies?.length !== rows.length)) throw new Error('The saved replies belong to another version of the cases.');
  if (options.live && options.save) await writeFile(options.save, JSON.stringify(run));
  const report = { cases: rows.length, reader: run ? run.model : 'rules', ...(run ? { failed: run.failed } : {}), datasets: {} };
  const answers = run ? rows.map((row, index) => readReply(row, run.replies[index])) : rows.map(readByRules), baseline = rows.map(readByRules);
  for (const name of DATASETS.map(path => path.split('/').at(-1))) {
    const picked = rows.map((_, index) => index).filter(index => rows[index].dataset === name), pick = list => picked.map(index => list[index]);
    const rules = score(pick(rows), pick(baseline)), fields = score(pick(rows), pick(answers));
    report.datasets[name] = { fields, rules };
    console.log(`\n${name}: ${picked.length} cases, read by ${report.reader}`);
    for (const [field, entry] of Object.entries(fields).sort()) console.log(`  ${field.padEnd(34)} n=${String(entry.cases).padStart(4)}  accuracy ${percent(entry.accuracy).padStart(6)} (rules ${percent(rules[field].accuracy)})  recall ${percent(entry.recall).padStart(6)}  precision ${percent(entry.precision).padStart(6)}`);
  }
  report.gates = gates(Object.values(report.datasets).map(entry => entry.fields));
  console.log('\nready to switch:', Object.entries(report.gates).filter(([, ok]) => ok).map(([family]) => family).join(', ') || 'none');
  if (options.out) await writeFile(options.out, JSON.stringify(report, null, 2) + '\n');
}
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
