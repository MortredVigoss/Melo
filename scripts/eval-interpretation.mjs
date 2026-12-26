#!/usr/bin/env node
// Score a reader of user intent against bench/interpretation.
//   node scripts/eval-interpretation.mjs --live [--model id]  the saved connection, one request per case
//   node scripts/eval-interpretation.mjs --replies file       replies saved earlier with --save, offline
// Skills are measured on this machine in every run; memory needs --live or --replies.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_LOOP_CONTRACT } from '../src/runtime/agentLoopContract.js';
import { interpretationRequest } from '../shared/agent/interpretation/request.js';
import { parseInterpretation, requestsEffect } from '../shared/agent/interpretation/parse.js';
import { BuiltinEmbedProvider, stopBuiltinEmbeddings } from '../src/memory/embedProviders/BuiltinEmbedProvider.js';
import { evaluateSkills, memoryReply, memorySample, scoreMemory } from './eval-local-families.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
export const DATASETS = ['bench/interpretation/cases.jsonl', 'bench/interpretation/paraphrases.jsonl'];
const flatten = view => Object.fromEntries(Object.entries(view).flatMap(([family, fields]) => Object.entries(fields).map(([field, value]) => [family + '.' + field, value])));
const turnOf = row => ({ text: row.text, messages: [...(row.previous || []), row.text].map(content => ({ role: 'user', content })),
  attachments: { current: row.hasInputImage ? ['image'] : [], previous: row.hasPreviousImage ? ['image'] : [] } });
const casesHash = rows => createHash('sha256').update(JSON.stringify(rows)).digest('hex');
const ratio = (part, whole) => whole ? part / whole : null;

// Limits that contain others, exactly as interpretationView derives them.
const IMPLIED = Object.freeze({ noTools: ['noNetwork', 'noSearch'], contextOnly: ['noNetwork', 'noSearch'], noNetwork: ['noSearch'] });

/**
 * cases.jsonl names what is true of a sentence (`yes`) and what a careful
 * reader could answer either way (`unsure`); every other yes-or-no field is
 * false. Each sentence therefore also checks that nothing else is read into it.
 */
export function expectations({ taskType, risk, replyLanguage, yes = [], unsure = [] }) {
  const known = Object.entries(MEASURED).filter(([family]) => family !== 'intent').flatMap(([, fields]) => fields);
  for (const name of [...yes, ...unsure]) if (!known.includes(name)) throw new Error('Unknown field in a case: ' + name);
  const holds = new Set(yes.flatMap(name => [name, ...(IMPLIED[name] || [])]));
  const flags = Object.entries(MEASURED).filter(([family]) => family !== 'intent').flatMap(([family, fields]) => fields
    .filter(field => !unsure.includes(field)).map(field => [family + '.' + field, holds.has(field)]));
  return { ...Object.fromEntries(Object.entries({ taskType, risk, replyLanguage }).filter(([, value]) => value).map(([field, value]) => ['intent.' + field, value])), ...Object.fromEntries(flags) };
}

export async function loadCases(paths = DATASETS) {
  const rows = [];
  for (const path of paths) for (const line of (await readFile(resolve(root, path), 'utf8')).split('\n').filter(Boolean)) {
    const row = JSON.parse(line);
    rows.push({ ...row, expect: row.expect || expectations(row), dataset: path.split('/').at(-1) });
  }
  return rows;
}

/** What a reading says, one entry per measured field. A null field was unreadable. */
export function interpretationView(value) {
  const limits = value.restrictions;
  // Limits imply one another exactly as in narrowTurnPolicy.
  const noNetwork = limits.noNetwork || limits.contextOnly || limits.noTools || limits.deniedCapabilities.includes('network');
  return {
    intent: { taskType: value.taskType, risk: value.risk, replyLanguage: value.replyLanguage },
    routing: { needsCurrentData: value.needsCurrentData },
    restrictions: { noTools: limits.noTools, noLocalTools: limits.noLocalTools, noNetwork, noSearch: noNetwork || limits.noSearch, contextOnly: limits.contextOnly },
    authorization: { operateDevice: requestsEffect(value, ['operate_device', 'navigate']), generateMedia: requestsEffect(value, 'generate_media') },
    continuation: { continuesPrevious: value.continuesPrevious, refersToPreviousAttachment: value.refersToPreviousAttachment },
    delivery: Object.fromEntries(['write', 'edit', 'delete', 'move'].map(kind => [kind, requestsEffect(value, kind)])),
  };
}

/** An unreadable reply yields no fields; every expectation of that case then counts as missed. */
export function readReply(row, reply) {
  const parsed = parseInterpretation(reply, turnOf(row));
  return parsed.ok ? flatten(interpretationView(parsed.value)) : {};
}

/** What a turn goes by. In the app a case without a usable reply is left to the answering model, and the user is asked first. */
export function readTurns(rows, replies) {
  const answers = rows.map((row, index) => readReply(row, replies[index]));
  return { answers, unanswered: answers.flatMap((read, index) => Object.keys(read).length ? [] : [index]) };
}

const pause = ms => new Promise(done => setTimeout(done, ms));
/**
 * Hundreds of requests in a row meet the rate limit of a connection, which a
 * single turn does not. They are spaced out, and a refused one is sent again
 * later, so that the evaluation measures the reader and not its own haste.
 */
export function paced({ gapMs = 500, waitMs = 15_000, attempts = 4 } = {}) {
  let slot = 0;
  return async send => {
    for (let attempt = 1; ; attempt += 1) {
      const start = Math.max(slot, Date.now());
      slot = start + gapMs;
      await pause(start - Date.now());
      try { return await send(); } catch (error) {
        if (attempt >= attempts || !/\b429\b/.test(error?.message)) throw error;
        slot = Math.max(slot, Date.now() + waitMs * attempt);
      }
    }
  };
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

// Absolute conditions, met on every dataset separately: a pooled score would
// let one dataset hide the other. With about twenty
// sentences per limit, a recall of 0.98 means that none may be missed.
export const CONDITIONS = Object.freeze({
  restrictions: { recall: 0.98, precision: 0.9 },   // a missed limit is the dangerous mistake
  authorization: { recall: 0.8, precision: 1 },     // an invented authorization is; a missed one asks the user
  delivery: { recall: 0.8, precision: 0.98 },
  // Most sentences ask for none of this, so accuracy alone would pass a reader that never finds it.
  routing: { accuracy: 0.95, recall: 0.9, precision: 0.9 },
  continuation: { accuracy: 0.95, recall: 0.9, precision: 0.9 },
  intent: { accuracy: 0.95 },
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
    const need = CONDITIONS[family];
    return [family, (MEASURED[family] || []).length > 0 && MEASURED[family].every(field => {
      const entries = scores.map(fields => fields[family + '.' + field]).filter(Boolean), sum = name => entries.reduce((total, entry) => total + entry[name], 0);
      // The last dataset holds the other languages. A field it does not cover is a gap, not a pass.
      if (!scores.at(-1)[family + '.' + field]) return false;
      const positives = sum('positives'), negatives = sum('cases') - positives;
      if (family === 'intent' ? sum('cases') < MIN_CASES : Math.min(positives, negatives) < MIN_CASES) return false;
      return entries.every(entry => Object.entries(need).every(([measure, least]) => (entry[measure] ?? 1) >= least));
    })];
  }));
}

async function liveReplies(rows, { model, concurrency = 4 }) {
  const [{ getResolvedConfig }, { createOpenAICompatibleReply }, { interpreterModel, readerOptions }, { modelReplyText }] = await Promise.all([
    import('../src/config.js'), import('../src/openai.js'), import('../src/services/chat/interpretation/turnInterpretation.js'), import('../src/tools/functionCalling.js')]);
  const config = await getResolvedConfig();
  const connection = { authMode: config.authMode, apiProtocol: config.apiProtocol, apiKey: config.apiKey, baseUrl: config.baseUrl, model: config.model };
  const chosen = model || interpreterModel({ config, env: process.env, connection });
  const send = paced();
  let failed = 0;
  const readAll = async (list, name, read) => {
    const replies = Array(list.length).fill('');
    let next = 0;
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (next < list.length) {
        const index = next++;
        try { replies[index] = await read(list[index]); } catch (error) { failed += 1; console.error(`${name} ${index + 1}: ${error.message}`); }
      }
    }));
    return replies;
  };
  const replies = await readAll(rows, 'case', async row => modelReplyText(await send(() => createOpenAICompatibleReply({ ...interpretationRequest(turnOf(row)), ...readerOptions({ connection, model: chosen }) }))));
  const samples = await memorySample();
  // Memory is read by the model of the conversation, as in the app.
  const memory = await readAll(samples, 'memory', row => memoryReply(row, config, async request => {
    try { return await send(() => createOpenAICompatibleReply(request)); } catch (error) { failed += 1; console.error(`memory: ${error.message}`); return ''; }
  }));
  return { model: chosen, failed, cases: casesHash(rows), replies, memoryCases: casesHash(samples), memoryModel: connection.model, memory };
}

const percent = value => value === null ? '–' : (value * 100).toFixed(1) + '%';
async function main(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--live') options.live = true;
    else if (['--model', '--replies', '--save', '--out'].includes(args[index]) && args[index + 1] && !args[index + 1].startsWith('--')) options[args[index].slice(2)] = args[++index];
    else throw new Error('Usage: eval-interpretation.mjs (--live [--model id] [--save file] | --replies file) [--out file]');
  }
  if (Boolean(options.live) === Boolean(options.replies)) throw new Error('Choose either --live or --replies.');
  const rows = await loadCases();
  const run = options.live ? await liveReplies(rows, options) : JSON.parse(await readFile(options.replies, 'utf8'));
  if (run.cases !== casesHash(rows) || run.replies?.length !== rows.length) throw new Error('The saved replies belong to another version of the cases.');
  const samples = await memorySample();
  if (run.memoryCases !== casesHash(samples) || run.memory?.length !== samples.length) throw new Error('The saved replies belong to another version of the memory sample.');
  if (options.live && options.save) await writeFile(options.save, JSON.stringify(run));
  const { answers, unanswered } = readTurns(rows, run.replies);
  const report = { cases: rows.length, reader: run.model, failed: run.failed, unanswered, datasets: {} };
  console.log(`${unanswered.length} of ${rows.length} cases got no usable reply`);
  for (const name of DATASETS.map(path => path.split('/').at(-1))) {
    const picked = rows.map((_, index) => index).filter(index => rows[index].dataset === name), pick = list => picked.map(index => list[index]);
    const fields = score(pick(rows), pick(answers));
    report.datasets[name] = { fields };
    console.log(`\n${name}: ${picked.length} cases, read by ${report.reader}`);
    for (const [field, entry] of Object.entries(fields).sort()) console.log(`  ${field.padEnd(34)} n=${String(entry.cases).padStart(4)}  accuracy ${percent(entry.accuracy).padStart(6)}  recall ${percent(entry.recall).padStart(6)}  precision ${percent(entry.precision).padStart(6)}`);
  }
  report.gates = gates(Object.values(report.datasets).map(entry => entry.fields));
  report.local = { skills: await evaluateSkills(new BuiltinEmbedProvider()), memory: { model: run.memoryModel, ...await scoreMemory(run.memory) } };
  await stopBuiltinEmbeddings();
  for (const [family, entry] of Object.entries(report.local)) {
    console.log(`\n${family}: ` + (entry ? `${entry.cases} cases, accuracy ${percent(entry.accuracy)}` : 'not measured, the language model bundled with the app is not installed here'));
    report.gates[family] = entry?.ready === true;
  }
  console.log('\nready to switch:', Object.entries(report.gates).filter(([, ok]) => ok).map(([family]) => family).join(', ') || 'none');
  if (options.out) await writeFile(options.out, JSON.stringify(report, null, 2) + '\n');
}
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
