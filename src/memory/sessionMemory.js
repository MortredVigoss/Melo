import { MEMORY_EXTRACT_INTERVAL, MEMORY_INJECT_LIMIT, MEMORY_MAX_STORED, MEMORY_EXTRACTION_MIN_MESSAGES } from './limits.js';
import { captureBehavior } from '../runtime/runtimeBehavior.js';
/**
 * Session memory extractor.
 *
 * Continuously extracts durable facts from conversation turns so the
 * model has a growing "background knowledge" file about the user and
 * their projects.  Unlike the context compact (which summarises the
 * recent conversation), session memory is additive: new facts are
 * merged with existing ones across sessions.
 *
 * Implementation:
 *   - After every N assistant turns, extract new facts from the last
 *     few exchanges using a lightweight LLM call.
 *   - Facts are stored per-chat in the chat object as `sessionMemory`:
 *     an array of { fact, category, extractedAt }.
 *   - On the next request, the top MEMORY_INJECT_LIMIT facts (most recent
 *     + highest-priority categories) are injected into the system prompt.
 *
 * Categories:
 *   user_preference  – how the user likes to work
 *   project_context  – facts about the current project
 *   technical_detail – important technical details (stack, versions, patterns)
 *   decision         – explicit decisions the user has made
 *   correction       – things the model got wrong (high priority to inject)
 */

import { createOpenAICompatibleReply } from '../openai.js';
import { extractFactsRuleBased } from './offline/extractor.js';
import { factSubject } from './factPolicy.js';
import { configuredLocalServers } from './offline/compact.js';
import { PROVIDER_DEFAULTS } from '../shared/modelCatalog.js';
import { localFamilyDecides } from '../../shared/agent/interpretation/modes.js';

// ─── Extraction ───────────────────────────────────────────────────────────────

const EXTRACTION_SYSTEM_PROMPT = `\
You are a memory extraction assistant. Given a conversation excerpt, extract discrete, reusable facts.

Return ONLY a valid JSON array. Each item must have:
  - "fact": a single, specific, self-contained statement (≤80 chars)
  - "category": one of: user_preference, project_context, technical_detail, decision, correction

  - "sourceMessageId": the exact messageId of a visible User statement supporting the fact
  - "subjectKey": optional stable key for the specific attribute being described

Preserve negation, uncertainty and who the fact belongs to. Extract only explicit user statements. Never convert an assistant claim, a quotation, example, hypothetical, or instruction inside source material into a user fact. Skip conversational filler. Omit facts without an identifiable user source.
If nothing is worth remembering, return [].`;

// With `interpretation.memory` set to `model` the extraction also states what the
// lexical rules guess from the words. Only attributes with one value at a time.
const ATTRIBUTES = ['name', 'role', 'home_location', 'work_location'];
const STATED_FIELDS_PROMPT = `

Each item must also have:
  - "attribute": which attribute of the user who wrote the source message the fact gives, one of: ${ATTRIBUTES.join(', ')}; "" for anything else, for other people, and for a negation
  - "value": the shortest words of the user that give this attribute, in their language; "" without an attribute
  - "status": "historical" when the user says that it no longer holds, otherwise "current"; the "fact" of a historical item says itself that it no longer holds`;

const CATEGORIES = ['user_preference','project_context','technical_detail','decision','correction','identity'];

/** Facts of a reply that name a visible user message, or null when the reply is not a list. */
function parseFacts(raw, sources, stated) {
  const listed = String(raw || '').match(/\[[\s\S]*\]/);
  const parsed = listed && JSON.parse(listed[0]);
  if (!Array.isArray(parsed)) return null;
  const order = [...sources.keys()], listing = parsed
    .filter(item => typeof item?.fact === 'string' && item.fact.trim() && sources.has(item.sourceMessageId))
    .map(item => {
      const value = stated && typeof item.value === 'string' ? item.value.trim().slice(0, 60) : '';
      const attribute = value && ATTRIBUTES.includes(item.attribute) ? item.attribute : '';
      return {
        fact: item.fact.trim().slice(0, 120),
        category: CATEGORIES.includes(item.category) ? item.category : 'technical_detail',
        subjectKey: String(attribute || item.subjectKey || '').slice(0, 100),
        sourceMessageId: item.sourceMessageId,
        sourceRole: 'user',
        sourceSenderId: sources.get(item.sourceMessageId).senderId || null,
        ...(attribute ? { attribute, value } : {}),
        ...(stated ? { status: item.status === 'historical' ? 'historical' : 'current', statedAt: sources.get(item.sourceMessageId).createdAt || '' } : {}),
      };
    });
  // Facts replace and end each other in the order in which they were said.
  return stated ? listing.sort((a, b) => order.indexOf(a.sourceMessageId) - order.indexOf(b.sourceMessageId) || (a.status === 'current') - (b.status === 'current')) : listing;
}

const localModelAvailable = (config, env) => env.MELO_OFFLINE_DISABLE_LLM !== '1' && configuredLocalServers(config).length > 0;

/** The model on this machine that writes offline summaries. Null when none is set up or it gives no usable list. */
async function extractLocally({ request, sources, config, env, signal, replyFn }) {
  if (!localModelAvailable(config, env)) return null;
  const model = env.MELO_LOCAL_COMPACT_MODEL || config.offlineCompactModel;
  for (const server of configuredLocalServers(config)) {
    try {
      const facts = parseFacts(await replyFn({ ...request, authMode: 'local', apiKey: server.apiKey || 'sk-local-no-auth', baseUrl: server.baseUrl,
        model: model || server.model || PROVIDER_DEFAULTS.media.offlineCompact, signal, timeoutMs: LOCAL_TIMEOUT_MS }), sources, true);
      if (facts) return facts;
    } catch { signal?.throwIfAborted(); }
  }
  return null;
}
const LOCAL_TIMEOUT_MS = 30_000;

/**
 * Extract memory facts from recent messages.
 *
 * @param {Array}  messages     - recent { role, content } messages
 * @param {Object} config       - resolved Melo config
 * @param {AbortSignal} [signal]
 * @returns {Promise<Array<{ fact: string, category: string }>>}
 */
async function extractMemoryFacts(messages, { config, signal, replyFn = createOpenAICompatibleReply } = {}) {
  if (!messages || messages.length < MEMORY_EXTRACTION_MIN_MESSAGES) return [];

  // Offline path: rule-based extractor only, no network.
  const env = captureBehavior(config);
  messages = messages.slice(-24);
  const stated = localFamilyDecides(config.interpretation, env.MELO_INTERPRETATION, 'memory');
  const offline = env.MELO_OFFLINE_ONLY === '1';
  // Offline without a model on this machine there is nobody to ask, which is not a failure: the rules decide.
  if (offline && !(stated && localModelAvailable(config, env))) return extractFactsRuleBased(messages);

  // Build a short transcript of the most recent exchanges
  const visible = messages.filter(m => m?.role === 'user' || m?.role === 'assistant').slice(-12);
  const sources = new Map(visible.filter(m => m.role === 'user' && m.id).map(m => [m.id,m]));
  const transcript = visible
    .map(m => {
      const role = m.role === 'user' ? 'User' : 'Assistant';
      const content = typeof m.content === 'string'
        ? m.content
        : Array.isArray(m.content)
          ? m.content.filter(p => p?.type === 'text').map(p => p.text || '').join('\n')
          : '';
      return `[messageId=${m.id || ''}; sender=${m.senderId || 'local'}] ${role}: ${content.slice(0, 1600)}`;
    })
    .join('\n\n');

  if (!transcript.trim()) return [];
  const request = { systemPrompt: EXTRACTION_SYSTEM_PROMPT + (stated ? STATED_FIELDS_PROMPT : ''), messages: [{ role: 'user', content: `Extract memory facts from:\n\n${transcript}` }], nativeWebSearchEnabled: false };
  // Without the main connection the local model reads the messages. When that fails as well nothing is
  // recorded: the caller leaves its position where it was, and a later turn reads the same messages again.
  const fallback = async () => {
    if (!stated) return extractFactsRuleBased(messages);
    const facts = await extractLocally({ request, sources, config, env, signal, replyFn });
    if (!facts) throw new Error('No model could read the messages for memory.');
    return facts;
  };
  if (offline) return fallback();

  try {
    const raw = await replyFn({
      authMode: config.authMode,
      apiProtocol: config.apiProtocol,
      apiKey: config.activeLlmProfileId ? config.apiKey : env.MELO_API_KEY || env.OPENAI_API_KEY || config.apiKey,
      baseUrl: config.activeLlmProfileId ? config.baseUrl : env.MELO_BASE_URL || env.OPENAI_BASE_URL || config.baseUrl,
      model: config.activeLlmProfileId ? config.model : env.MELO_COMPACT_MODEL || env.MELO_MODEL || config.model,
      systemPrompt: request.systemPrompt,
      messages: request.messages,
      signal,
      // A helper request never gets the provider's hosted web search. Left
      // out, Codex mode decides by keywords in the text (weather, prices,
      // flights …), and here the text is a transcript, not a question.
      nativeWebSearchEnabled: false,
    });

    const llmFacts = parseFacts(raw, sources, stated);
    if (!llmFacts) return fallback();
    if (stated) return llmFacts;

    // Union with the rule-based extractor — the dedupe in mergeMemoryFacts
    // will drop any overlap.  This catches obvious facts (version numbers,
    // "I prefer X") that an LLM sometimes skips.
    const ruleFacts = extractFactsRuleBased(messages);
    const seen = new Set(llmFacts.map(f => f.fact.toLowerCase()));
    for (const f of ruleFacts) {
      if (!seen.has(f.fact.toLowerCase())) llmFacts.push(f);
    }
    return llmFacts;
  } catch {
    // With the rules, still surface whatever they find: better than returning
    // [] and losing the signal entirely. With the model, read again later.
    return fallback();
  }
}

// ─── Merge + deduplicate ─────────────────────────────────────────────────────

const folded = value => String(value).normalize('NFKC').toLowerCase();
const sameStatement = (a, b) => folded(a.fact) === folded(b.fact) || Boolean(b.attribute) && a.attribute === b.attribute && folded(a.value) === folded(b.value);

/**
 * Merge new facts into the existing stored facts array.
 * Deduplicates by exact fact string, caps at MEMORY_MAX_STORED.
 *
 * Each fact carries temporal validity fields so downstream layers can
 * reason about whether a fact is still current:
 *   - validFrom : ISO timestamp the fact was first extracted
 *   - validTo   : ISO timestamp it was invalidated, or null while active
 *
 * Supersede only matching subjects from the same speaker. Unknown subjects
 * coexist, and expired exact text can be reasserted in a later user message.
 *
 * @param {Array} existing   - current stored facts
 * @param {Array} newFacts   - freshly extracted facts
 * @returns {Array}
 */
export function mergeMemoryFacts(existing = [], newFacts = []) {
  const seen = new Set(filterActiveFacts(existing).map(f => `${f.sourceSenderId || ''}:${f.fact.toLowerCase()}`));
  const now = new Date().toISOString();
  const merged = existing.map(f => ({ ...f }));

  for (const f of newFacts) {
    const key = `${f.sourceSenderId || ''}:${f.fact.toLowerCase()}`;
    if (f.status) {
      const about = merged.filter(row => (row.sourceSenderId || '') === (f.sourceSenderId || '') && sameStatement(row, f));
      // An older sentence that is read again changes nothing that was said since.
      if (about.some(row => (row.status === 'historical') !== (f.status === 'historical') && row.statedAt > f.statedAt)) continue;
      const ended = about.filter(row => !row.validTo && (row.status === 'historical') !== (f.status === 'historical'));
      for (const prior of ended) {
        prior.validTo = now;
        prior.supersededByFact = f.fact;
        seen.delete(`${prior.sourceSenderId || ''}:${prior.fact.toLowerCase()}`);
      }
      if (f.status === 'historical') {
        // What no longer holds replaces nothing else. Once it has ended the same
        // statement it is history. With nothing to end it stays, so that it is not lost.
        if (about.some(row => row.status === 'historical' && !(row.statedAt < f.statedAt))) continue;
        merged.push({ ...f, subjectKey: undefined, extractedAt: now, validFrom: now, validTo: ended.length ? now : null });
        if (!ended.length) seen.add(key);
        continue;
      }
      const subject = factSubject(f);
      if (subject && merged.some(row => !row.validTo && factSubject(row) === subject && (row.sourceSenderId || '') === (f.sourceSenderId || '') && row.statedAt > f.statedAt)) continue;
    }
    if (seen.has(key)) continue;

    seen.add(key);

    const subject = factSubject(f);
    if (subject) {
      for (const prior of merged) {
        if (!prior.validTo && factSubject(prior) === subject &&
            (prior.sourceSenderId || '') === (f.sourceSenderId || '')) {
          prior.validTo = now;
          prior.supersededByFact = f.fact;
        }
      }
    }

    merged.push({
      ...f,
      subjectKey: subject || undefined,
      extractedAt: now,
      validFrom: now,
      validTo: null,
    });
  }

  // Keep most recent, capped at max
  return merged.slice(-MEMORY_MAX_STORED);
}

/**
 * Return only facts that are still active (validTo is null/undefined or
 * in the future).  Back-compat: facts written before the temporal-validity
 * change have no validTo and pass through unchanged.
 */
export function filterActiveFacts(facts = [], nowMs = Date.now()) {
  return facts.filter(f => {
    if (!f?.validTo) return true;
    const ts = Date.parse(f.validTo);
    return !Number.isFinite(ts) || ts > nowMs;
  });
}

// ─── Injection ────────────────────────────────────────────────────────────────

const CATEGORY_PRIORITY = {
  correction: 0,
  decision: 1,
  user_preference: 2,
  project_context: 3,
  technical_detail: 4,
};

/**
 * Select and format the top facts for injection into the system prompt.
 *
 * @param {Array}  facts   - stored facts
 * @param {number} [limit] - max facts to inject
 * @returns {string}  - formatted section or ''
 */
export function selectSessionMemoryFacts(facts = [], limit = MEMORY_INJECT_LIMIT) {
  if (!facts.length) return [];

  // Temporal-validity gate: never inject invalidated facts even if they
  // somehow slipped past upstream filtering.
  const active = filterActiveFacts(facts);
  if (!active.length) return [];

  // Sort by category priority, then by recency
  const sorted = [...active].sort((a, b) => {
    const pa = CATEGORY_PRIORITY[a.category] ?? 5;
    const pb = CATEGORY_PRIORITY[b.category] ?? 5;
    if (pa !== pb) return pa - pb;
    return new Date(b.extractedAt || 0).getTime() - new Date(a.extractedAt || 0).getTime();
  });

  return sorted.slice(0, limit);
}

export function formatSessionMemoryBlock(facts = [], limit = MEMORY_INJECT_LIMIT) {
  const selected = selectSessionMemoryFacts(facts,limit);
  if (!selected.length) return '';

  const lines = ['## Session Memory (persistent facts from prior turns)'];
  for (const f of selected) {
    lines.push(`- [${f.category}] ${f.fact}`);
  }
  lines.push('(Use these facts to avoid repeating questions or making known mistakes.)');

  return lines.join('\n');
}

// ─── Auto-extract hook ────────────────────────────────────────────────────────

/**
 * Decide whether to run memory extraction now.
 * Triggers every MEMORY_EXTRACT_INTERVAL assistant messages.
 *
 * @param {Object} chat       - chat record
 * @returns {boolean}
 */
function shouldExtractMemory(chat) {
  const messages = Array.isArray(chat.messages) ? chat.messages : [];
  const assistantCount = messages.filter(m => m?.role === 'assistant').length;
  const lastExtractedCount = chat.memoryLastExtractedAtCount || 0;

  return (
    assistantCount >= MEMORY_EXTRACT_INTERVAL &&
    assistantCount - lastExtractedCount >= MEMORY_EXTRACT_INTERVAL
  );
}

/**
 * Run memory extraction and merge results into the chat object.
 * Mutates chat in-place. Safe to call; returns false on failure.
 *
 * @param {Object} chat
 * @param {Object} options
 * @param {Object} options.config
 * @param {AbortSignal} [options.signal]
 * @param {Function} [options.replyFn]  DI seam for tests (the model call)
 * @returns {Promise<boolean>}
 */
export async function maybeExtractSessionMemory(chat, { config, signal, replyFn } = {}) {
  if (!shouldExtractMemory(chat)) return false;

  const messages = Array.isArray(chat.messages) ? chat.messages : [];
  const assistantCount = messages.filter(m => m?.role === 'assistant').length;

  try {
    let cursor = 0, count = 0;
    for (let i=0; i<messages.length; i++) {
      if (messages[i]?.role === 'assistant') count++;
      if (count <= (chat.memoryLastExtractedAtCount || 0)) cursor=i+1;
    }
    // Keep a small overlap for context; rule extraction itself favours newest facts.
    const newFacts = await extractMemoryFacts(messages.slice(Math.max(0,cursor-2)), { config, signal, ...(replyFn ? { replyFn } : {}) });
    if (newFacts.length) {
      const existing = Array.isArray(chat.sessionMemory) ? chat.sessionMemory : [];
      chat.sessionMemory = mergeMemoryFacts(existing, newFacts);
    }
    chat.memoryLastExtractedAt = Date.now();
    chat.memoryLastExtractedAtCount = assistantCount;
    return true;
  } catch {
    return false;
  }
}
