import { scopeMatches, hasApprovalSurface, announcePromptClosed } from '../safety/permissionContext.js';
import { recordPermission } from '../safety/permissionAudit.js';
import { permissionReceipt, rememberPermissionDecision } from '../safety/permissionReceipts.js';
import { currentRequestContext, runWithRequestContext } from '../runtime/requestScope.js';
import { createRequestContext } from '../runtime/requestContext.js';
import { resolveRuntimePaths } from '../runtime/paths.js';
import { waitForAnswer } from '../runtime/userWait.js';
/**
 * Tool permission manager.
 *
 * Because Melo is a client-server app (Node.js ↔ WebView via HTTP/SSE),
 * we can't block synchronously for user input. Instead:
 *
 *   1. Tool executor calls requestPermission(toolId, args, sseEmitter)
 *   2. A Promise is stored keyed by a unique requestId
 *   3. sseEmitter fires a "tool_permission" SSE event to the UI
 *   4. UI shows a dialog; user clicks Allow / Deny / Always Allow
 *   5. UI POSTs to /api/tools/permission-response
 *   6. resolvePermission(requestId, granted) is called
 *   7. The original Promise resolves → tool executes (or throws)
 *
 * Session rules persist in memory for the lifetime of the server process.
 * Persistent rules (alwaysAllow patterns) are stored in the user config.
 */

import { randomUUID } from 'node:crypto';
import { getResolvedConfig, loadConfig, saveConfig } from '../config.js';

// In-memory map: requestId → { resolve, reject, timeout, chatId }
const pendingRequests = new Map();

// Session-scoped "always allow" rules, keyed per-chat so that a permission
// granted inside Chat A does NOT silently apply to Chat B (or to Telegram
// requests, which share the same process). Shape: Map<chatId, Set<toolId>>.
const sessionAlwaysAllow = new Map();

// Session-scoped "always deny" rules, same shape.
const sessionAlwaysDeny = new Map();

// Sentinel chat id used when a caller doesn't supply one (e.g. ad-hoc
// CLI invocation, single-chat tests). Keeps a dedicated bucket rather
// than leaking into every chat's scope.
const DEFAULT_CHAT_SCOPE = '__default__';

function scopeKey(chatId) {
  return JSON.stringify([resolveRuntimePaths().home, String(chatId || DEFAULT_CHAT_SCOPE)]);
}

function ensureChatBucket(map, chatId) {
  const key = scopeKey(chatId);
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  return set;
}

function chatHas(map, chatId, toolId) {
  return map.get(scopeKey(chatId))?.has(toolId) === true;
}

// How long (ms) to wait for user response before auto-denying. A run that is kept
// for the user (runtime/userWait.js) waits as long as it takes instead.
const PERMISSION_TIMEOUT_MS = 120_000;


// Task-scope rules (plan A phase A4-1, 2026-11-04): one card lets the user
// allow a member's gated tools for the current turn. Keyed by home + chat +
// turn request id; internal members share the lead's request context, and the
// runner clears the bucket when the turn ends. Only the user's card creates a
// rule: the lead never grants on the user's behalf.
const taskAllow = new Map();
function taskKey(chatId, turnRequestId) {
  return JSON.stringify([resolveRuntimePaths().home, String(chatId || DEFAULT_CHAT_SCOPE), String(turnRequestId || '')]);
}
function taskHas(chatId, turnRequestId, toolId) {
  return Boolean(turnRequestId) && taskAllow.get(taskKey(chatId, turnRequestId))?.has(toolId) === true;
}
export function getTaskPermissions(chatId, turnRequestId) {
  return [...(taskAllow.get(taskKey(chatId, turnRequestId)) || [])];
}
export function endTaskToolPermissions(context) {
  const turnRequestId = context?.requestId;
  if (!turnRequestId) return;
  for (const key of [...taskAllow.keys()]) if (JSON.parse(key)[2] === String(turnRequestId)) taskAllow.delete(key);
}

/**
 * Check whether a tool is already permitted without asking the user.
 * Returns 'allow', 'deny', or 'ask'.
 *
 * Session rules are scoped per-chatId: a grant in one chat does not apply
 * to another. Persistent config rules remain global (user-level policy).
 */
export async function checkPermissionRule(toolId, args = {}, chatId = undefined) {
  // Session deny overrides everything (for this chat)
  if (chatHas(sessionAlwaysDeny, chatId, toolId)) {
    return 'deny';
  }

  // Session allow (for this chat)
  if (chatHas(sessionAlwaysAllow, chatId, toolId)) {
    return 'allow';
  }

  // Task allow (this chat, this turn): granted from a member's task-scope card.
  if (taskHas(chatId, currentRequestContext()?.requestId, toolId)) {
    return 'allow';
  }

  // Persistent config rules (global — intentional; they represent a
  // user-level policy they've explicitly elected to persist)
  try {
    const config = await getResolvedConfig();
    const rules = Array.isArray(config.toolPermissionRules) ? config.toolPermissionRules : [];
    for (const rule of rules) {
      if (rule.toolId === toolId && scopeMatches(rule.permissionScope, currentRequestContext()?.permissionScope)) {
        recordPermission({operation:toolId,decision:rule.action,reason:rule.permissionScope ? '匹配角色与项目授权' : '匹配原有全局工具授权',ruleId:rule.id || rule.toolId});
        if (rule.action === 'allow') return 'allow';
        if (rule.action === 'deny') return 'deny';
      }
    }
  } catch {
    // Config read failure → fall through to 'ask'
  }

  return 'ask';
}

/**
 * Request permission to run a tool.
 * Returns true if permitted, throws if denied or timed out.
 *
 * @param {string}   toolId        - tool identifier
 * @param {Object}   args          - tool arguments (shown to user)
 * @param {Function} sseEmitter    - (event, payload) => void  (sends SSE to UI)
 * @param {AbortSignal} [signal]   - propagated abort
 * @param {string}   [chatId]      - scopes session-level rules to this chat
 * @returns {Promise<void>}        - resolves if allowed, throws if not
 */
export async function requestPermission(toolId, args, sseEmitter, signal, chatId = undefined, context = null) {
  context ||= currentRequestContext() || createRequestContext({ chatId, signal });
  if (currentRequestContext() !== context) {
    return runWithRequestContext(context, () => requestPermission(toolId, args, sseEmitter, signal, chatId, context));
  }
  signal?.throwIfAborted();
  const rule = await checkPermissionRule(toolId, args, chatId);
  signal?.throwIfAborted();
  if (rule === 'allow') return;
  if (rule === 'deny') throw new Error(`Tool "${toolId}" is not permitted by policy.`);

  // No approval surface → answer now instead of waiting the full timeout.
  // Remote channels (Telegram / Discord polling) call the executor without an
  // SSE emitter and the desktop UI does not poll pending requests, so a
  // request here could never be approved; it used to sit for 120 s and then
  // time out, blocking the whole polling loop meanwhile (2026-10-17 audit B-3).
  // Pass `context.permissionSurface = 'headless'` to opt back into waiting
  // (tests and future CLI prompts resolve via resolvePermission()).
  if (!hasApprovalSurface(sseEmitter, context) && context?.permissionSurface !== 'headless') {
    const error = new Error(`Tool "${toolId}" needs user approval, but this channel has no approval surface. Ask the user to run this action from the Melo desktop app instead.`);
    error.code = 'PERMISSION_NO_SURFACE';
    throw error;
  }

  const requestId = randomUUID();

  return new Promise((resolve, reject) => {
    const endWait = waitForAnswer(context, { requestId, ms: PERMISSION_TIMEOUT_MS, expire: () => {
      pendingRequests.delete(requestId);
      signal?.removeEventListener('abort', onAbort);
      announcePromptClosed(sseEmitter, requestId, 'timeout');
      reject(new Error(`Permission request for "${toolId}" timed out after ${PERMISSION_TIMEOUT_MS / 1000}s.`));
    } });

    // Handle external abort
    const onAbort = () => {
      endWait();
      pendingRequests.delete(requestId);
      announcePromptClosed(sseEmitter, requestId, 'cancelled');
      reject(new Error('Aborted.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    pendingRequests.set(requestId, {
      // Stash chatId on the pending entry so that resolvePermission can
      // key session rules to the right chat without requiring the UI to
      // echo it back in the POST body.
      chatId,
      context,
      toolId,
      resolve: () => {
        endWait();
        signal?.removeEventListener('abort', onAbort);
        pendingRequests.delete(requestId);
        resolve();
      },
      reject: (reason) => {
        endWait();
        signal?.removeEventListener('abort', onAbort);
        pendingRequests.delete(requestId);
        reject(new Error(reason || `Tool "${toolId}" was denied by the user.`));
      },
    });

    // Notify the UI
    if (typeof sseEmitter === 'function') {
      sseEmitter('tool_permission', {
        requestId,
        toolId,
        args,
        chatId,
        runId: context.runId,
        turnRequestId: context.requestId,
        permissionScope: context.permissionScope || null,
      });
    }
  });
}

// What the user answered in a turn, keyed by the ledger its lead and members share.
const turnAnswers = new WeakMap();
const UNCONFIRMED = {
  network: { unknown: "It could not be determined whether the user's message forbids going online", denied: 'The user does not want to go online for this message. Continue without online tools.' },
  media: { unknown: 'It could not be determined whether the user asked to produce media, which can cost them money', denied: 'The user does not want media to be produced for this message. Continue without it.' },
};

/**
 * The words of this turn leave something open that the user has to settle.
 * Ask once per turn and topic, for the lead and its members. The answer is
 * never stored: it says nothing about another message.
 */
export async function confirmTurn({ topics = [], toolId = '', sseEmitter, signal, chatId = undefined, context = null } = {}) {
  context ||= currentRequestContext() || createRequestContext({ chatId, signal });
  const turn = context.turnEffects;
  const answers = turn && (turnAnswers.get(turn) || turnAnswers.set(turn, new Map()).get(turn)) || new Map();
  const settle = async (topic, answer, own = false) => {
    const { decision } = await untilAborted(answer, signal);
    if (decision === 'task') return true;
    // Only an answer of the user stands for the rest of the turn.
    if (decision !== 'denied' && answers.get(topic) === answer) answers.delete(topic);
    signal?.throwIfAborted();
    // A member that was stopped took its question with it; this caller asks again.
    if (decision === 'cancelled' && !own) return false;
    const { unknown, denied } = UNCONFIRMED[topic];
    if (decision === 'no-surface') throw Object.assign(new Error(`${unknown}, and this channel cannot ask. Nothing was sent. Continue without this tool, and tell the user that they can send the message again and say plainly what they want.`), { code: 'PERMISSION_NO_SURFACE' });
    throw new Error(decision === 'denied' ? denied : `${unknown}, and the question to the user was not answered. Continue without this tool.`);
  };
  signal?.throwIfAborted();
  // An answer that is there, or on its way, comes first: it may make another question pointless.
  const allowed = new Set();
  const answered = () => topics.find(topic => !allowed.has(topic) && answers.has(topic));
  for (let topic = answered(); topic; topic = answered()) if (await settle(topic, answers.get(topic))) allowed.add(topic);
  const open = topics.filter(topic => !allowed.has(topic));
  if (!open.length) return;
  const answer = requestTaskScopeApproval({ toolIds: [toolId], sseEmitter, signal, chatId, context, confirm: open });
  // One refusal of two questions does not tell which of them was meant, so only the last one, the larger step, stands.
  const main = open.at(-1);
  for (const topic of open) answers.set(topic, topic === main ? answer : answer.then(row => {
    if (row.decision !== 'denied') return row;
    answers.delete(topic);
    return { decision: 'cancelled' };
  }));
  await settle(main, answer, true);
}

/** The user has asked for this in words that were found, so the turn need not ask. */
export function settleTurnQuestion(context, topic) {
  const turn = context?.turnEffects;
  if (turn) (turnAnswers.get(turn) || turnAnswers.set(turn, new Map()).get(turn)).set(topic, Promise.resolve({ decision: 'task' }));
}

/** New words may forbid what the user agreed to before: ask again. A refusal stands, and so does a question that is still open. */
export async function reopenTurnQuestion(context, topic) {
  const answers = turnAnswers.get(context?.turnEffects), answer = answers?.get(topic);
  if (answer && (await Promise.race([answer, null]))?.decision === 'task' && answers.get(topic) === answer) answers.delete(topic);
}

/** Someone else's question must not hold a caller that was stopped. */
function untilAborted(work, signal) {
  if (!signal) return work;
  let stop;
  const aborted = new Promise((_, reject) => { stop = () => reject(signal.reason); if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true }); });
  return Promise.race([work, aborted]).finally(() => signal.removeEventListener('abort', stop));
}

// A local address the user allowed (or refused, for this turn) is kept beside
// the tool rules under a name no tool can have, so it ends and is listed and
// revoked with them. It covers one host, port and address, never a tool.
const addressRule = rule => `network:${rule}`;
const refusedAddress = rule => `network-refused:${rule}`;
export function localAddressAllowed(rule, chatId, turnRequestId) {
  return chatHas(sessionAlwaysAllow, chatId, addressRule(rule)) || taskHas(chatId, turnRequestId, addressRule(rule));
}

/**
 * A page read met an address on this machine or the local network. Ask whether
 * it may be opened, for this turn or this chat. Resolves to the decision of
 * requestTaskScopeApproval; a refusal stands for the rest of the turn.
 */
export async function requestLocalAddress({ toolId, address, sseEmitter, signal, chatId = undefined, context = null }) {
  context ||= currentRequestContext() || createRequestContext({ chatId, signal });
  const known = () => address.rules.some(rule => taskHas(chatId, context.requestId, refusedAddress(rule))) ? 'denied'
    : address.rules.every(rule => localAddressAllowed(rule, chatId, context.requestId)) ? 'task' : null;
  // Parallel reads of one address share one card: the later ones wait for its answer.
  const question = JSON.stringify([taskKey(chatId, context.requestId), address.rules]);
  while (addressQuestions.has(question)) {
    try { await untilAborted(addressQuestions.get(question), signal); } catch { return { decision: 'cancelled', toolIds: [toolId] }; }
  }
  const decision = known();
  if (decision) return { decision, toolIds: [toolId] };
  const asking = requestTaskScopeApproval({ toolIds: [toolId], sseEmitter, signal, chatId, context, address }).then(answer => {
    if (answer.decision === 'denied') grantForTurn(chatId, context.requestId, address.rules.map(refusedAddress));
    return answer;
  }).finally(() => addressQuestions.delete(question));
  addressQuestions.set(question, asking);
  return asking;
}
const addressQuestions = new Map();
function grantForTurn(chatId, turnRequestId, ids) {
  if (!turnRequestId) return;
  const key = taskKey(chatId, turnRequestId);
  if (!taskAllow.has(key)) taskAllow.set(key, new Set());
  for (const id of ids) taskAllow.get(key).add(id);
}

/**
 * Ask the user, with one card, to allow a member's gated tools for this turn
 * (plan A phase A4-1). Resolves to a decision and never throws: 'task'
 * (allowed for this turn), 'session' (this chat), 'always' (persisted),
 * 'denied', 'timeout', 'cancelled', 'no-surface' or 'none' (nothing to ask).
 * Rules are written by resolvePermission when the user answers the card.
 * `schedule` turns it into the card for one new scheduled task, which it describes.
 */
export async function requestTaskScopeApproval({ toolIds = [], task = '', label = '', sseEmitter, signal, chatId = undefined, context = null, confirm = null, address = null, schedule = null } = {}) {
  context ||= currentRequestContext() || createRequestContext({ chatId, signal });
  const ids = [...new Set((Array.isArray(toolIds) ? toolIds : []).filter(id => typeof id === 'string' && id.trim()))];
  if (!ids.length) return { decision: 'none', toolIds: [] };
  if (signal?.aborted) return { decision: 'cancelled', toolIds: ids };
  if (!hasApprovalSurface(sseEmitter, context) && context?.permissionSurface !== 'headless') return { decision: 'no-surface', toolIds: ids };
  const requestId = randomUUID();
  return new Promise(resolve => {
    let settled = false;
    const finish = decision => {
      if (settled) return;
      settled = true;
      endWait();
      signal?.removeEventListener('abort', onAbort);
      pendingRequests.delete(requestId);
      if (decision === 'timeout' || decision === 'cancelled') announcePromptClosed(sseEmitter, requestId, decision);
      resolve({ decision, toolIds: ids, requestId });
    };
    const endWait = waitForAnswer(context, { requestId, ms: PERMISSION_TIMEOUT_MS, expire: () => finish('timeout') });
    const onAbort = () => finish('cancelled');
    signal?.addEventListener('abort', onAbort, { once: true });
    pendingRequests.set(requestId, { kind: 'task_scope', chatId, context, toolId: '', toolIds: ids, task: String(task || ''), label: String(label || ''), confirm, address, schedule,
      resolve: scope => finish(scope || 'task'), reject: () => finish('denied') });
    if (typeof sseEmitter === 'function') {
      sseEmitter('tool_permission', {
        requestId,
        kind: 'task_scope',
        toolIds: ids,
        task: String(task || '').slice(0, 2000),
        label: String(label || ''),
        ...(confirm ? { confirm } : {}),
        ...(address ? { address: { url: String(address.url).slice(0, 2000), host: address.host, port: address.port, addresses: address.addresses } } : {}),
        ...(schedule ? { schedule } : {}),
        chatId,
        runId: context.runId,
        turnRequestId: context.requestId,
        permissionScope: context.permissionScope || null,
        agentId: context.turnBinding?.role,
      });
    }
  });
}

/**
 * Called by /api/tools/permission-response when the user responds.
 *
 * @param {string}  requestId
 * @param {boolean} granted
 * @param {string}  [scope] - 'once' | 'session' | 'always'
 * @param {string}  toolId  - needed when scope is 'session' or 'always'
 */
export async function resolvePermission(requestId, granted, scope = 'once', toolId = '') {
  const pending = pendingRequests.get(requestId);
  if (!pending) return permissionReceipt(requestId) || { ok: false, reason: 'Unknown or expired request.' };
  if (pending.context.home !== resolveRuntimePaths().home) return { ok: false, reason: 'Permission belongs to another home.' };
  const taskScope = pending.kind === 'task_scope';
  if (taskScope) {
    if (toolId && !pending.toolIds.includes(toolId)) return { ok: false, reason: 'Tool does not match the permission request.' };
  } else {
    if (toolId && toolId !== pending.toolId) return { ok: false, reason: 'Tool does not match the permission request.' };
    toolId = pending.toolId;
  }
  if (currentRequestContext() !== pending.context) {
    return runWithRequestContext(pending.context, () => resolvePermission(requestId, granted, scope, toolId));
  }
  if (pending.context.signal?.aborted) return { ok: false, reason: 'Request was cancelled.' };
  if (pending.resolving) return { ok: false, reason: 'A decision is already being applied.' };
  if (taskScope) {
    // These answers are about one message or one new schedule and never become a rule.
    const single = pending.confirm || pending.schedule;
    if (scope === 'once' || single) scope = 'task';
    if (!['task', 'session', 'always'].includes(scope) || pending.address && scope === 'always') return { ok: false, reason: 'Invalid permission scope.' };
    pending.resolving = true;
    try {
      const chatId = pending.chatId;
      if (pending.address) {
        const { host, port, rules } = pending.address;
        if (granted) { if (scope === 'task') grantForTurn(chatId, pending.context.requestId, rules.map(addressRule)); else for (const rule of rules) ensureChatBucket(sessionAlwaysAllow, chatId).add(addressRule(rule)); }
        recordPermission({ operation: pending.toolIds[0], decision: granted ? 'allow' : 'deny', reason: `用户决定 · 访问本机或局域网 ${host}:${port}${granted ? ` · ${scope}` : ''}` }, pending.context);
      } else if (granted) {
        for (const id of pending.toolIds) {
          if (single) { /* Leaves no rule behind. */ }
          else if (scope === 'task') grantForTurn(chatId, pending.context.requestId, [id]);
          else if (scope === 'session') ensureChatBucket(sessionAlwaysAllow, chatId).add(id);
          else await persistPermissionRule(id, 'allow');
          recordPermission({ operation: id, decision: 'allow', reason: `用户决定 · 本次任务卡片 · ${scope}` }, pending.context);
        }
      } else {
        for (const id of pending.toolIds) recordPermission({ operation: id, decision: 'deny', reason: '用户决定 · 本次任务卡片' }, pending.context);
      }
      rememberPermissionDecision(requestId);
      if (granted) pending.resolve(scope); else pending.reject();
      return { ok: true };
    } catch (error) {
      pending.resolving = false;
      return { ok: false, reason: `无法保存授权：${error.message}` };
    }
  }
  if (!['once', 'session', 'always'].includes(scope)) return { ok: false, reason: 'Invalid permission scope.' };
  pending.resolving = true;
  try {

  // The chatId was captured when the request was created; using it here
  // guarantees session rules land in the right per-chat bucket even if
  // concurrent chats resolve permissions interleaved.
  const chatId = pending.chatId;

  // Apply scope rules before resolving
  if (toolId) {
    if (scope === 'session' && granted) {
      ensureChatBucket(sessionAlwaysAllow, chatId).add(toolId);
    } else if (scope === 'session' && !granted) {
      ensureChatBucket(sessionAlwaysDeny, chatId).add(toolId);
    } else if (scope === 'always' && granted) {
      // Persist to config (global — 'always' scope is user-level policy)
      await persistPermissionRule(toolId, 'allow');
    } else if (scope === 'always' && !granted) {
      await persistPermissionRule(toolId, 'deny');
    }
  }

  recordPermission({operation:toolId,decision:granted ? 'allow' : 'deny',reason:`用户决定 · ${scope}`}, pending.context);
  rememberPermissionDecision(requestId);
  if (granted) {
    pending.resolve();
  } else {
    pending.reject(`Tool "${toolId || requestId}" was denied by the user.`);
  }

  return { ok: true };
  } catch (error) {
    pending.resolving = false;
    return { ok: false, reason: `无法保存授权：${error.message}` };
  }
}

/**
 * Persist a permanent permission rule to the user config.
 *
 * IMPORTANT: Uses `loadConfig()` (pure disk state) rather than
 * `getResolvedConfig()` because the latter injects env-var overrides
 * (MELO_API_KEY, OPENAI_API_KEY, MELO_BASE_URL, MELO_SYSTEM_PROMPT, ...)
 * and a runtime-only `codexAuth` object. Persisting those back to disk
 * would bake transient env values into the file. `saveConfig` also
 * normalizes any missing field to DEFAULT_CONFIG's value, so we MUST
 * spread the full current config — otherwise apiKey / whisperApiKey /
 * domainCookies / minimaxApiKey / lastFmApiKey / tavilyApiKey /
 * serpApiKey / etc. all get wiped the moment a user clicks
 * "Always allow" on any tool.
 */
export async function persistPermissionRule(toolId, action) {
  const permissionScope = currentRequestContext()?.permissionScope || null;
  // Wrap in withConfigLock so two concurrent "Always allow" clicks
  // (or a permission write racing an updateModelConfig) can't both
  // load the same baseline and have one overwrite the other.
  const { withConfigLock } = await import('../config.js');
  await withConfigLock(async () => {
    const current = await loadConfig();
    const rules = Array.isArray(current.toolPermissionRules) ? [...current.toolPermissionRules] : [];
    const idx = rules.findIndex(r => r.toolId === toolId && JSON.stringify(r.permissionScope || null) === JSON.stringify(permissionScope));
    if (idx >= 0) {
      rules[idx] = { toolId, action, ...(permissionScope ? {permissionScope,id:rules[idx].id || randomUUID(),createdAt:Date.now()} : {}) };
    } else {
      rules.push({ toolId, action, ...(permissionScope ? {permissionScope,id:randomUUID(),createdAt:Date.now()} : {}) });
    }
    await saveConfig({ ...current, toolPermissionRules: rules });
  });
}

/**
 * Clear session-scope permission rules.
 *
 * - With a chatId: clears only that chat's session rules (safe to call
 *   when the user starts a new chat in a single tab without affecting
 *   other concurrent chats).
 * - Without a chatId: clears *all* session rules across all chats — use
 *   only for admin/debug flows (e.g. "reset everything" button), not for
 *   per-chat lifecycle.
 */
export function clearSessionPermissions(chatId = undefined) {
  if (chatId === undefined) {
    sessionAlwaysAllow.clear();
    sessionAlwaysDeny.clear();
    return;
  }
  const key = scopeKey(chatId);
  sessionAlwaysAllow.delete(key);
  sessionAlwaysDeny.delete(key);
}

/**
 * Get session-scope rules.
 *
 * - With a chatId: returns `{ allow: [...], deny: [...] }` for that chat.
 * - Without a chatId: returns a flattened view (union across all chats)
 *   so the legacy admin UI keeps working. Callers that need per-chat
 *   isolation must pass the chatId.
 */
export function getSessionPermissions(chatId = undefined) {
  if (chatId !== undefined) {
    const key = scopeKey(chatId);
    return {
      allow: [...(sessionAlwaysAllow.get(key) || [])],
      deny: [...(sessionAlwaysDeny.get(key) || [])],
    };
  }
  const allow = new Set();
  const deny = new Set();
  for (const set of sessionAlwaysAllow.values()) for (const id of set) allow.add(id);
  for (const set of sessionAlwaysDeny.values()) for (const id of set) deny.add(id);
  return { allow: [...allow], deny: [...deny] };
}

/**
 * Get all pending permission requests (for debug/admin).
 */
export function getPendingPermissions() {
  return [...pendingRequests.keys()];
}
