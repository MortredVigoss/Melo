/**
 * Phase 3D — background skill-proposal clustering.
 *
 * This module scans recent chat / task activity and proposes candidate
 * skills the user might want to save. It is intentionally offline,
 * synchronous, and free of I/O — the job scheduler calls it with a window
 * of activity, it returns an array of proposals, and the caller persists
 * them into an in-memory store. A `/api/skill-proposals` route can then
 * serve the store to the UI.
 *
 * A proposal is a workflow that came back: conversations of their own that went through similar tools and
 * changed something with them. What a tool does is what the shared table says of it (toolEffects.js); until
 * 2026-12-26 a list of names guessed it. The suggestions read tool calls out of the text of a reply, where
 * they have not stood since tools are called natively, so nothing was ever suggested.
 */

import { toolEffect } from '../../shared/agent/toolEffects.js';
import {
  UPGRADE_SIMILARITY_THRESHOLD,
  computeSkillCandidateSimilarity,
  buildUpgradeProposal,
} from './skillUpgrade.js';

const DEFAULT_MIN_TOOL_CALLS = 3;
const DEFAULT_MIN_OCCURRENCES = 2;
const DEFAULT_MAX_TURNS_SCANNED = 200;
const DEFAULT_CLUSTER_SIMILARITY = 0.5;

const fromConnector = id => /^mcp(?::|__)/.test(id);
const parsed = text => { try { return JSON.parse(text) || {}; } catch { return {}; } };
const changes = call => !fromConnector(call.toolId) && toolEffect(call.toolId, call.args || {}) === 'write';

/**
 * Extract tool invocations from a list of messages:
 *   - A reply with the record of its tool calls (`metadata.toolChain`,
 *     toolProtocol.js), which is how a conversation keeps them.
 *   - A message with `role:'tool'` and a `toolName` field (our parser
 *     output).
 *   - An assistant message whose content contains `<tool_call>…</tool_call>`
 *     blocks with a `"name"` field.
 *
 * Returns an array of `{ turnIndex, toolId, args }`.
 */
export function extractToolCallsFromMessages(messages) {
  if (!Array.isArray(messages)) return [];
  const out = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m) continue;
    const recorded = (m.metadata?.toolChain?.turns || []).flatMap(turn => turn?.toolCalls || []);
    if (recorded.length) {
      for (const call of recorded) if (call?.name) out.push({ turnIndex: i, toolId: String(call.name), args: parsed(call.arguments) });
      continue;
    }
    if (m.role === 'tool' && m.toolName) {
      out.push({ turnIndex: i, toolId: String(m.toolName), args: m.args || null });
      continue;
    }
    if ((m.role === 'assistant' || m.role === 'user') && typeof m.content === 'string') {
      const re = /<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/g;
      let match;
      while ((match = re.exec(m.content)) !== null) {
        try {
          const parsed = JSON.parse(match[1]);
          if (parsed && typeof parsed.name === 'string') {
            out.push({ turnIndex: i, toolId: parsed.name, args: parsed.arguments || null });
          }
        } catch {
          // Swallow parse failures — a malformed <tool_call> block is not
          // strong evidence of a skill candidate.
        }
      }
    }
  }
  return out;
}

/**
 * Compute a rough similarity score between two tool-call sequences.
 * Score is Jaccard over the multiset of tool ids — 0 means disjoint,
 * 1 means identical distribution. Order-insensitive by design; a sequence
 * that uses the same tools in a different order is still a reasonable
 * cluster candidate.
 */
function toolCallSimilarity(a, b) {
  const toSet = arr => new Set(arr.map(tc => tc.toolId.toLowerCase()));
  const A = toSet(a);
  const B = toSet(b);
  if (A.size === 0 && B.size === 0) return 1;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  const union = new Set([...A, ...B]).size;
  return union === 0 ? 0 : inter / union;
}

/**
 * Build a human-readable summary of a sequence — used as the proposal's
 * title until the user asks for a full LLM draft.
 */
function summarizeSequence(sequence) {
  const counts = new Map();
  for (const tc of sequence.toolCalls) {
    counts.set(tc.toolId, (counts.get(tc.toolId) || 0) + 1);
  }
  const parts = Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([id, n]) => (n > 1 ? `${id} ×${n}` : id));
  return `Uses ${parts.join(', ')}`;
}

/**
 * Core proposal heuristic.
 *
 * Input: an array of "activity" records — `{ chatId, messages, taskId }`.
 * Output: an array of skill proposals, newest first.
 *
 * An activity counts when it has at least `minToolCalls` tool invocations and one of them went to a connector
 * or changed a file. Activities whose tools are similar (Jaccard ≥ clusterSimilarity) are one workflow, and a
 * workflow is proposed once it occurred `minOccurrences` times.
 */
/**
 * Skills that Melo ships itself (source === 'melo-bundle') — and any
 * built-in skills — are considered read-only to the upgrade flow: they
 * can only be modified by backend code / a new install, never via a
 * user-facing upgrade proposal. Keeping them out of the candidate set
 * means that when a user's activity strongly resembles a bundled skill,
 * we fall through to a "create a new (user-owned) skill" proposal and
 * future evolution happens on that new user skill instead.
 */
function isUpgradableSkill(skill) {
  if (!skill) return false;
  if (skill.source === 'melo-bundle') return false;
  // Built-in skills are in-memory only and not in customSkills anyway,
  // but guard here too so accidental inclusion is safe.
  if (skill.origin === 'built-in') return false;
  return true;
}

/**
 * Given a cluster built during proposal clustering, find the existing
 * skill it most closely resembles. Returns `{ skill, score }` when the
 * best match clears `threshold`, otherwise null.
 *
 * Bundled / built-in skills are filtered out before matching so the
 * upgrade flow never targets them.
 */
function pickBestMatchingSkill(cluster, existingSkills, threshold) {
  if (!Array.isArray(existingSkills) || existingSkills.length === 0) return null;
  let best = null;
  for (const skill of existingSkills) {
    if (!isUpgradableSkill(skill)) continue;
    const score = computeSkillCandidateSimilarity(skill, cluster);
    if (score >= threshold && (best === null || score > best.score)) {
      best = { skill, score };
    }
  }
  return best;
}

export function proposeSkillsFromActivity(activities, {
  minToolCalls = DEFAULT_MIN_TOOL_CALLS,
  minOccurrences = DEFAULT_MIN_OCCURRENCES,
  clusterSimilarity = DEFAULT_CLUSTER_SIMILARITY,
  maxTurnsScanned = DEFAULT_MAX_TURNS_SCANNED,
  // Phase 3.4.2: when provided, clusters that strongly resemble an
  // existing skill are emitted as upgrade proposals instead of create
  // proposals. Empty/undefined means "always create" (the old behavior).
  existingSkills = [],
  upgradeThreshold = UPGRADE_SIMILARITY_THRESHOLD,
  nowFn = () => Date.now(),
} = {}) {
  if (!Array.isArray(activities)) return [];

  // Step 1: per-activity extraction.
  const candidates = [];
  for (const activity of activities) {
    const msgs = Array.isArray(activity?.messages) ? activity.messages.slice(-maxTurnsScanned) : [];
    if (msgs.length === 0) continue;
    const toolCalls = extractToolCallsFromMessages(msgs);
    if (toolCalls.length < minToolCalls) continue;
    const involvesConnectors = toolCalls.some(tc => fromConnector(tc.toolId));
    const involvesWrites = toolCalls.some(changes);
    if (!involvesConnectors && !involvesWrites) continue;
    candidates.push({
      chatId: activity.chatId || null,
      taskId: activity.taskId || null,
      toolCalls,
      messages: msgs,
      involvesConnectors,
      involvesWrites,
    });
  }
  if (candidates.length === 0) return [];

  // Step 2: the same workflow in several conversations is one proposal. The newest conversation comes first.
  const clusters = [];
  for (const sample of candidates) {
    const known = clusters.find(cluster => toolCallSimilarity(cluster.toolCalls, sample.toolCalls) >= clusterSimilarity);
    if (known) { known.samples.push(sample); known.toolCalls = known.toolCalls.concat(sample.toolCalls); }
    else clusters.push({ chatId: sample.chatId, toolCalls: sample.toolCalls.slice(), samples: [sample] });
  }
  const proposals = [];
  for (const cl of clusters) {
    if (cl.samples.length < minOccurrences) continue;
    // Named after the conversation it was first seen in, so the scan after the next reply finds it again: with the
    // time in its name the same workflow was new every time, also after the user had dismissed it.
    const first = cl.samples.at(-1), origin = first.chatId || first.taskId || 'unscoped';
    // Before proposing a brand-new skill, look for an existing one this workflow belongs to.
    const match = pickBestMatchingSkill(cl, existingSkills, upgradeThreshold);
    const upgrade = match && buildUpgradeProposal(match.skill, cl, { nowFn, seedId: `upgrade-${match.skill.id}-${origin}` });
    if (upgrade) { proposals.push({ ...upgrade, similarityScore: match.score }); continue; }
    proposals.push({
      seedId: `proposal-${origin}`,
      kind: 'create',
      chatId: cl.chatId,
      occurrences: cl.samples.length,
      toolCallCount: cl.toolCalls.length,
      involvesConnectors: cl.samples.some(s => s.involvesConnectors),
      involvesWrites: cl.samples.some(s => s.involvesWrites),
      summary: summarizeSequence(cl),
      sampleMessages: cl.samples[0].messages,
      createdAt: nowFn(),
    });
  }

  proposals.sort((a, b) => b.createdAt - a.createdAt);
  return proposals;
}

// ─── In-memory proposal store for /api/skill-proposals ───────────────────────
//
// The server wires this as a singleton and exposes it read-only. Dismissed
// proposals are remembered by `dismissedIds` so the polling job doesn't
// keep resuggesting them.

export function createSkillProposalStore({
  maxEntries = 50,
  nowFn = () => Date.now(),
} = {}) {
  const proposals = new Map(); // seedId -> proposal
  const dismissed = new Set(); // seedId

  function prune() {
    if (proposals.size <= maxEntries) return;
    // Drop the oldest by createdAt until we fit.
    const sorted = Array.from(proposals.values()).sort((a, b) => a.createdAt - b.createdAt);
    const toDrop = sorted.length - maxEntries;
    for (let i = 0; i < toDrop; i++) proposals.delete(sorted[i].seedId);
  }

  return {
    addMany(batch) {
      let added = 0;
      for (const p of batch) {
        if (!p?.seedId) continue;
        if (dismissed.has(p.seedId)) continue;
        if (proposals.has(p.seedId)) continue; // dedupe by seedId
        proposals.set(p.seedId, { ...p, persistedAt: nowFn() });
        added++;
      }
      prune();
      return added;
    },
    list() {
      return Array.from(proposals.values()).sort((a, b) => b.createdAt - a.createdAt);
    },
    get(seedId) {
      return proposals.get(seedId) || null;
    },
    dismiss(seedId) {
      if (!seedId) return false;
      dismissed.add(seedId);
      return proposals.delete(seedId);
    },
    clear() {
      proposals.clear();
      dismissed.clear();
    },
    size() {
      return proposals.size;
    },
    isDismissed(seedId) {
      return dismissed.has(seedId);
    },
  };
}

export const defaultSkillProposalStore = createSkillProposalStore();

// ─── Test exports ───────────────────────────────────────────────────────────
export const __internals__ = {
  toolCallSimilarity,
  summarizeSequence,
  isUpgradableSkill,
  pickBestMatchingSkill,
};
