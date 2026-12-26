import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { measuredReader, normalizeInterpretation } from '../../../../shared/agent/interpretation/modes.js';
import { choicesField } from '../../../../shared/agent/choices.js';
import { interpretationRequest } from '../../../../shared/agent/interpretation/request.js';
import { parseInterpretation } from '../../../../shared/agent/interpretation/parse.js';
import { estimateTextTokens } from '../../../../shared/agent/tokenEstimate.js';
import { interpretationSchema } from '../../../../shared/agent/interpretation/schema.js';
import { createOpenAICompatibleReply } from '../../../openai.js';
import { modelReplyText } from '../../../tools/functionCalling.js';
import { LLM_PROVIDERS } from '../../../shared/llmProviders.js';
import { PROVIDER_DEFAULTS } from '../../../shared/modelCatalog.js';
import { resolveUsageConnection } from '../../../runtime/usageLedger.js';
import { turnModel } from '../conversationSelection.js';

// One structured request that reads only the user's own words. It never throws
// and never decides anything by itself: a failed request yields no value, and the
// answering model understands the message alone (shared/agent/interpretation/reading.js).
const CACHE_LIMIT = 200;
const cache = new Map();
export function clearInterpretationCache() { cache.clear(); }

const OPENAI_HOST = new URL(LLM_PROVIDERS.find(row => row.id === 'openai').baseUrl).hostname;
const hostOf = value => { try { return new URL(value).hostname; } catch { return ''; } };

/** The connection and model of the turn itself, resolved as in chatExecutionRunner.js. */
export function interpretationConnection(config = {}, env = {}, agentModel = '') {
  const saved = Boolean(config.activeLlmProfileId);
  return { authMode: config.authMode, apiProtocol: config.apiProtocol,
    apiKey: saved ? config.apiKey : env.MELO_API_KEY || env.OPENAI_API_KEY || config.apiKey,
    baseUrl: saved ? config.baseUrl : env.MELO_BASE_URL || env.OPENAI_BASE_URL || config.baseUrl,
    model: turnModel(config, env, agentModel) };
}

/** The usage limits saved for this connection, or null. An unclear connection is refused by the request itself. */
function usagePolicy(config, connection) {
  if (connection.authMode !== 'api-key') return null;
  try {
    const { usageBudget } = resolveUsageConnection(config, { ...connection, activeLlmProfileId: config.activeLlmProfileId });
    return usageBudget?.limits?.length ? usageBudget : null;
  } catch { return null; }
}

// A cost limit admits only models with a known price.
const affordable = (policy, model) => !policy?.limits.some(row => row.metric === 'cost') || Boolean(policy.prices?.[model] || policy.prices?.['*']);

/** An explicit choice, else the small model this connection is known to serve, else the turn's own model. */
export function interpreterModel({ config = {}, env = {}, connection }) {
  const chosen = String(env.MELO_INTERPRETER_MODEL || '').trim() || normalizeInterpretation(config.interpretation).model;
  if (chosen) return chosen;
  const preset = PROVIDER_DEFAULTS.auxiliary.interpreter[connection.authMode];
  const served = connection.authMode === 'codex' || hostOf(connection.baseUrl) === OPENAI_HOST;
  return preset && served && config.modelCatalogs?.[connection.authMode]?.includes(preset) && affordable(usagePolicy(config, connection), preset) ? preset : connection.model;
}

/** Whether the live evaluation covered whoever would read a turn on this connection. */
export const measuredTurn = options => measuredReader({ authMode: options.connection.authMode, model: interpreterModel(options) });

// Without thinking the small model often writes on after a complete answer. A service that enforces the
// shape of the reply ends it there; the others are only told about it in the prompt.
const OUTPUT_SCHEMA = { name: 'interpretation', schema: interpretationSchema() };

/** What every request for a reading has in common, in a turn and in the evaluation. */
export function readerOptions({ connection, model }) {
  const { interpreter, interpreterReasoning } = PROVIDER_DEFAULTS.auxiliary, { authMode } = connection;
  return { purpose: 'interpretation', providerProfile: 'fast', authMode, apiProtocol: connection.apiProtocol, apiKey: connection.apiKey, baseUrl: connection.baseUrl, model,
    ...(model === interpreter[authMode] && interpreterReasoning[authMode] ? { fastReasoningEffort: interpreterReasoning[authMode] } : {}),
    ...(authMode === 'codex' ? { outputSchema: OUTPUT_SCHEMA } : {}),
    nativeWebSearchEnabled: false };
}

// A reading is cut off at its deadline by design, and then nobody reports what it
// used. A limited connection would stop until the user has corrected that entry,
// so the request brings an estimate that is held for it and stands in for a missing report.
function usageEstimate({ systemPrompt, messages, maxTokens }) {
  const input = Math.ceil(estimateTextTokens(systemPrompt + messages.map(row => row.content).join('\n')) * 4 / 3);
  return { input, output: maxTokens, cached: 0, cacheWrite: 0, tokens: input + maxTokens };
}

/** A provider that ignores its deadline must not hold a turn that waits for the reading. */
async function withDeadline(work, ms, signal) {
  const controller = new AbortController();
  let timer;
  const expired = new Promise((_, reject) => {
    const stop = error => { reject(error); controller.abort(error); };
    timer = setTimeout(() => stop(Object.assign(new Error('Interpretation timed out.'), { code: 'TIMEOUT' })), ms);
    if (signal?.aborted) stop(signal.reason); else signal?.addEventListener('abort', () => stop(signal.reason), { once: true, signal: controller.signal });
  });
  expired.catch(() => {});
  try { return await Promise.race([work(controller.signal), expired]); }
  finally { clearTimeout(timer); controller.abort(); }
}

function remember(key, value) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
}

async function interpret({ turn, config, env, connection, signal, createReply, receipts, withinMs }) {
  const request = interpretationRequest(turn);
  if (!request) return { ok: false, reason: 'NO_TEXT' };
  const model = interpreterModel({ config, env, connection });
  const key = createHash('sha256').update(JSON.stringify([connection.authMode, connection.baseUrl, model, turn])).digest('hex');
  if (cache.has(key)) { remember(key, cache.get(key)); return { ok: true, value: cache.get(key), model, cached: true }; }
  const timeoutMs = Math.ceil(Math.min(request.timeoutMs, withinMs));
  const reply = await withDeadline(deadline => createReply({
    ...readerOptions({ connection, model }),
    systemPrompt: request.systemPrompt, messages: request.messages, maxTokens: request.maxTokens,
    ...(usagePolicy(config, connection) ? { usageEstimate: usageEstimate(request) } : {}),
    // Reading has to be quick. A caller that needs it asks a second time itself, within the same limit.
    timeoutMs, signal: deadline, retryFailed: false,
    onProviderResponse: receipt => { receipts.push({ ...receipt, purpose: 'interpretation' }); },
  }), timeoutMs, signal);
  const parsed = parseInterpretation(modelReplyText(reply), turn);
  if (parsed.ok) remember(key, parsed.value);
  return { ...parsed, model };
}

/** Always resolves to `{ ok, value | reason, model, durationMs, receipts }`. `withinMs` can shorten the time limit of the contract, not extend it. */
export async function interpretTurn({ text = '', messages = [], attachments = {}, config = {}, env = {}, connection, signal, withinMs = Infinity, createReply = createOpenAICompatibleReply }) {
  const turn = { text, attachments, messages: messages.map(row => ({ role: row?.role, content: row?.content, ...(row?.isToolResult ? { isToolResult: true } : {}), ...choicesField(row) })) };
  const started = performance.now(), receipts = [];
  const outcome = await interpret({ turn, config, env, connection, signal, createReply, receipts, withinMs })
    .catch(error => ({ ok: false, reason: signal?.aborted ? 'CANCELLED' : error?.code || error?.name || 'REQUEST_FAILED' }));
  return Object.freeze({ ...outcome, durationMs: Math.round(performance.now() - started), receipts });
}
