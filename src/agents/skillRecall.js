import { createHash } from 'node:crypto';
import { cosineSimilarity } from '../memory/embeddings.js';
import { BuiltinEmbedProvider } from '../memory/embedProviders/BuiltinEmbedProvider.js';

// Skills whose authored description means the same as the request, in whatever
// words or language. Only the model bundled with Melo is used, so neither the
// message nor the skill leaves this device, whichever provider memory uses.
// Similarities of this model lie close together: a skill has to clear a floor
// and come close to the best one. Both values are estimates until measured.
const RECALL = Object.freeze({ keep: 4, floor: 0.82, behindBest: 0.03, waitMs: 2500, textChars: 1200 });
const CACHE_LIMIT = 1000;
const vectors = new Map();

async function vectorOf(text, provider) {
  const key = createHash('sha256').update(provider.modelId + '\n' + text).digest('hex');
  if (vectors.has(key)) { const saved = vectors.get(key); vectors.delete(key); vectors.set(key, saved); return saved; }
  const vector = await provider.embed(text);
  if (vector) { vectors.set(key, vector); if (vectors.size > CACHE_LIMIT) vectors.delete(vectors.keys().next().value); }
  return vector;
}

const describe = skill => [skill.name, skill.description, (skill.triggers || []).join(', ')].filter(Boolean).join('. ').slice(0, RECALL.textChars);

async function rank(skills, text, provider) {
  const request = await vectorOf(text.slice(0, RECALL.textChars), provider);
  if (!request) return [];
  const rows = [];
  for (const skill of skills) {
    const vector = await vectorOf(describe(skill), provider);
    if (vector) rows.push({ id: skill.id, score: cosineSimilarity(request, vector) });
  }
  rows.sort((a, b) => b.score - a.score);
  return rows.filter(row => row.score >= Math.max(RECALL.floor, rows[0].score - RECALL.behindBest)).slice(0, RECALL.keep);
}

/** IDs of the related skills, best first. Empty when the model is missing, fails or takes too long; what it has read by then is kept for the next turn. */
export async function recallSkills(skills, text, { provider = new BuiltinEmbedProvider(), waitMs = RECALL.waitMs } = {}) {
  const candidates = (skills || []).filter(skill => skill?.enabled && skill.type !== 'executable' && describe(skill));
  if (!candidates.length || !String(text || '').trim()) return [];
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(() => resolve([]), waitMs); });
  try { return (await Promise.race([rank(candidates, String(text).trim(), provider), late])).map(row => row.id); }
  catch { return []; }
  finally { clearTimeout(timer); }
}
