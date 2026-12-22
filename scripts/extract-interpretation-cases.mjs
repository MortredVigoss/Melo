#!/usr/bin/env node
// Rebuild bench/interpretation/cases.jsonl from the existing tests and the
// shared contract fixtures: one line per user message with the fields those
// tests are about. The expected values are what the rules answer in a passing
// test, so the file measures parity with the rules, not absolute quality. An
// answer that depended on something the reader is not given (assistant text,
// host capabilities, saved triggers) is left out.
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { requestedFiles } from '../shared/agent/evidence.js';
import { readByRules } from './eval-interpretation.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
export const CASES_PATH = 'bench/interpretation/cases.jsonl';
const RULES = /getRequestNetworkPolicy|initialTurnPolicy|classifyByRules|classifyLocalRequest|classifyRisk|publicLookupRequest|continuedRequest|planRequest|detectReplyLanguage|inferImageTask|startGoal|observationLedger|\bop: ?'(?:plan|requestPolicy|lookupIntent|intent|locale)'/;
const userTexts = (messages, text) => {
  const rows = (Array.isArray(messages) ? messages : []).filter(row => row?.role === 'user' && typeof row.content === 'string').map(row => row.content);
  if (rows.at(-1) === text) rows.pop();
  return rows;
};
const hasImage = messages => (messages || []).some(row => row?.role === 'user' && Array.isArray(row.content) && row.content.some(part => part?.type === 'image_url'));
const limits = policy => ({ 'restrictions.noTools': policy.toolsForbidden === true, 'restrictions.noLocalTools': policy.localToolsForbidden === true,
  'restrictions.noNetwork': policy.fetchForbidden === true, 'restrictions.noSearch': policy.searchForbidden === true, 'restrictions.contextOnly': policy.contextOnly === true });

/** One recorded call → the case it describes, or null when it says nothing about intent. */
export function caseFromCall({ name, args, result }) {
  const [first, second, third] = args;
  if (name === 'planRequest') {
    const { text, messages, capabilities } = first || {};
    const names = [...(capabilities?.executors || []), ...(capabilities?.grants || [])];
    if (typeof text !== 'string') return null;
    const previous = userTexts(messages, text), expect = {};
    if (previous.length) expect['continuation.continuesPrevious'] = result.continuation === 'explicit-retry';
    if (names.some(id => id === 'phone_use' || id === 'phone_action')) expect['authorization.operateDevice'] = result.route === 'phone' || result.reason === 'PHONE_UNAVAILABLE' || result.research?.navigate === true;
    return { text, previous, expect };
  }
  if (typeof first !== 'string') return null;
  const base = { text: first, previous: userTexts(second, first) };
  switch (name) {
    case 'getRequestNetworkPolicy': return { text: first, previous: [], expect: limits(result) };
    case 'initialTurnPolicy': return { ...base, expect: limits(result) };
    case 'classifyByRules': return result ? { text: first, previous: [], expect: { 'intent.taskType': result } } : null;
    case 'classifyRisk': return { text: first, previous: [], expect: { 'intent.risk': result } };
    case 'classifyLocalRequest': return { text: first, previous: userTexts(second?.contextMessages, first), expect: { 'intent.taskType': result.taskType, 'intent.risk': result.riskLevel } };
    case 'publicLookupRequest': return { ...base, expect: { 'routing.needsCurrentData': result } };
    case 'continuedRequest': return { ...base, expect: { 'continuation.continuesPrevious': result !== null } };
    case 'detectReplyLanguage': return result ? { text: first, previous: [], expect: { 'intent.replyLanguage': result } } : null;
    // The goal's own file operands are read below; the call only supplies the sentence.
    case 'startGoal': case 'observationLedger': return { text: first, previous: [], expect: {} };
    case 'inferImageTask': return third ? null : { ...base, ...(hasImage(second) ? { hasInputImage: true } : {}), expect: { 'authorization.generateMedia': ['generate', 'edit'].includes(result?.action) } };
    default: return null;
  }
}

/** Merge by message. A field two tests expect differently is ambiguous and is dropped. */
export function mergeCases(rows) {
  const merged = new Map();
  for (const row of rows) {
    if (!row || !row.text.trim() || row.text.length > 2000) continue;
    const key = JSON.stringify([row.text, row.previous, row.hasInputImage === true]);
    const entry = merged.get(key) || { text: row.text, ...(row.previous.length ? { previous: row.previous } : {}), ...(row.hasInputImage ? { hasInputImage: true } : {}), expect: {}, dropped: new Set() };
    for (const [field, value] of Object.entries(row.expect)) {
      if (entry.dropped.has(field)) continue;
      if (Object.hasOwn(entry.expect, field) && entry.expect[field] !== value) { delete entry.expect[field]; entry.dropped.add(field); }
      else entry.expect[field] = value;
    }
    merged.set(key, entry);
  }
  return [...merged.entries()].sort(([a], [b]) => a < b ? -1 : 1).map(([, { dropped, ...row }]) => row).filter(row => Object.keys(row.expect).length);
}

async function testFiles(directory) {
  const found = [];
  for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
    const path = directory + '/' + entry.name;
    if (entry.isDirectory()) { if (!['node_modules', 'dist'].includes(entry.name)) found.push(...await testFiles(path)); }
    else if (entry.name.endsWith('.test.js') && RULES.test(await readFile(join(root, path), 'utf8'))) found.push(path);
  }
  return found;
}

/** Keep only expectations that follow from the message, the earlier messages and the attachment. */
export function reachable(rows) {
  return rows.map(row => {
    const answer = readByRules(row);
    return { ...row, expect: Object.fromEntries(Object.entries(row.expect).filter(([field, value]) => answer[field] === value)) };
  }).filter(row => Object.keys(row.expect).length);
}

export async function extractCases() {
  const home = await mkdtemp(join(tmpdir(), 'melo-cases-'));
  try {
    const output = join(home, 'calls.jsonl');
    await writeFile(output, '');
    for (const file of [...await testFiles('shared'), ...await testFiles('src')].sort()) {
      const run = spawnSync(process.execPath, ['--import', join(root, 'scripts/interpretation-case-recorder.mjs'), file],
        { cwd: root, encoding: 'utf8', timeout: 120_000, env: { ...process.env, MELO_HOME: join(home, 'melo'), MELO_TEST_MODE: '1', MELO_CASE_OUTPUT: output } });
      if (run.status !== 0) throw new Error(`${file} did not pass; its expectations cannot be used.\n${(run.stdout + run.stderr).slice(-2000)}`);
    }
    const calls = (await readFile(output, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
    const { fixtures } = JSON.parse(await readFile(join(root, 'shared/protocol/agent-loop.json'), 'utf8'));
    const rows = [
      ...calls.map(caseFromCall),
      ...fixtures.intentRules.filter(row => row.expected).map(row => ({ text: row.text, previous: [], expect: { 'intent.taskType': row.expected } })),
      ...fixtures.intentContext.map(row => ({ text: row.text, previous: row.previous ? [row.previous] : [], expect: { 'intent.taskType': row.expected.taskType, 'intent.risk': row.expected.riskLevel } })),
      ...fixtures.riskLevel.map(row => ({ text: row.text, previous: [], expect: { 'intent.risk': row.expected } })),
    ];
    // Goals with explicit file operands say which file effects are requested.
    const kinds = { write: 'write', mkdir: 'write', edit: 'edit', delete: 'delete', move: 'move' };
    for (const row of [...rows]) {
      if (!row) continue;
      for (const request of requestedFiles(row.text)) if (kinds[request.operation]) {
        rows.push({ text: row.text, previous: row.previous, ...(row.hasInputImage ? { hasInputImage: true } : {}), expect: { ['delivery.' + kinds[request.operation]]: !request.forbidden } });
      }
    }
    return reachable(mergeCases(rows));
  } finally { await rm(home, { recursive: true, force: true }); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const cases = await extractCases();
  const body = cases.map(row => JSON.stringify(row)).join('\n') + '\n';
  const path = join(root, CASES_PATH);
  if (process.argv.includes('--check')) {
    if (await readFile(path, 'utf8') !== body) { console.error(`${CASES_PATH} is stale; run node scripts/extract-interpretation-cases.mjs`); process.exitCode = 1; }
  } else await writeFile(path, body);
  const fields = {};
  for (const row of cases) for (const field of Object.keys(row.expect)) fields[field] = (fields[field] || 0) + 1;
  console.log(`${cases.length} cases`, fields);
}
