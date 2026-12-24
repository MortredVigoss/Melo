// The two families that read something other than the current message: which
// skills belong to a request, and what a conversation states about its user.
// Small samples; scripts/eval-interpretation.mjs runs and reports them.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { recallSkills } from '../src/agents/skillRecall.js';
import { maybeExtractSessionMemory } from '../src/memory/sessionMemory.js';

const jsonl = async name => (await readFile(fileURLToPath(new URL('../bench/interpretation/' + name, import.meta.url)), 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
const NEED = 0.95;
const result = (rows, misses) => { const accuracy = (rows.length - misses.length) / rows.length; return { cases: rows.length, accuracy, ready: accuracy >= NEED, misses }; };

export async function skillSample() {
  const rows = await jsonl('skills.jsonl');
  return { catalog: rows.filter(row => row.skill).map(row => ({ enabled: true, type: 'prompt', triggers: [], ...row.skill })), cases: rows.filter(row => row.text) };
}
export const memorySample = () => jsonl('memory.jsonl');

/** Reads on this machine and costs nothing. Null when the bundled language model is not installed. */
export async function evaluateSkills(provider) {
  if (!await provider.isAvailable()) return null;
  const { catalog, cases } = await skillSample(), misses = [];
  for (const [index, row] of cases.entries()) {
    const found = await recallSkills(catalog, row.text, { provider, waitMs: 60_000 });
    if (row.expect ? !found.includes(row.expect) : found.length > 0) misses.push(index);
  }
  return result(cases, misses);
}

// Memory is read after several exchanges, so the statement follows a few that say nothing.
const conversation = text => ({ id: 'sample', source: 'eval', sessionMemory: [], messages: ['.', '.', '.', text].flatMap((content, index) => [
  { id: 'u' + index, role: 'user', content }, { id: 'a' + index, role: 'assistant', content: '.' }]) });

/** The raw reply per case, so that a run can be saved and scored again. `replyFn` sends one request. */
export async function memoryReply(row, config, replyFn) {
  let reply = '';
  await maybeExtractSessionMemory(conversation(row.text), { config: { ...config, interpretation: { memory: 'model' } }, replyFn: async request => (reply = await replyFn(request)) });
  return String(reply || '');
}

const folded = value => String(value).normalize('NFKC').toLowerCase().trim();
const agrees = (stated, expected) => stated.attribute === expected.attribute && stated.status === expected.status && expected.value.some(value => folded(value) === folded(stated.value));

/** Right means every expected attribute with its value and status, and no other one. */
export async function scoreMemory(replies) {
  const cases = await memorySample(), misses = [];
  for (const [index, row] of cases.entries()) {
    const chat = conversation(row.text), read = await maybeExtractSessionMemory(chat, { config: { authMode: 'api-key', interpretation: { memory: 'model' } }, replyFn: async () => replies[index] || '' });
    const stated = chat.sessionMemory.filter(fact => fact.attribute);
    if (!read || !row.expect.every(expected => stated.some(fact => agrees(fact, expected))) || !stated.every(fact => row.expect.some(expected => agrees(fact, expected)))) misses.push(index);
  }
  return result(cases, misses);
}
