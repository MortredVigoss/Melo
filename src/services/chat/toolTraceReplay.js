// Tool-trace replay (2026-10-17 design audit T-D / option D2).
//
// When a turn ends cancelled or failed, the tools it already ran are lost to
// the next turn: the Responses chain lives only in the loop's transient
// messages and the assistant message is never written. This module turns
// the turn's ToolInvocationRecords (D1 jsonl) into one short plain-text
// assistant message — tool name + args digest + status, ≤600 chars, oldest
// first — and persists it into the chat so it enters the next turn's history
// and the compaction transcript. Plain text carries no call ids, so nothing
// protocol-specific can leak across chats.

import { randomUUID } from 'node:crypto';
import { effectBinding } from '../../../shared/agent/evidence.js';
import { callEffect, interruptionCode } from '../../../shared/agent/toolEffects.js';
import { toolSettlement } from '../../../shared/agent/turnLifecycle.js';
import { getMcpTool } from '../../tools/mcpRegistry.js';
import { getTool } from '../../tools/registry.js';
import { readRunInvocations, toolArgsDigest } from '../../tools/toolInvocationRecord.js';
import { updateStateAtomically } from '../../state/stateStore.js';
import { ensureSelectedEntities } from '../../state/stateSelections.js';
import { normalizeMessageBlocks } from '../../domain/message/messageBlocks.js';
import { refreshChatMemorySummary } from '../../memory/chatThreadContext.js';
import { isProviderFailureAssistantMessage } from './messageBuilder.js';
import { requestIdentity } from '../../runtime/requestContext.js';
import { AGENT_LOOP_CONTRACT, fillTemplate } from '../../runtime/agentLoopContract.js';

// Prefix, labels, line format and size are shared with the iPhone loop
// (shared/protocol/agent-loop.json); both write the same trace text.
const TRACE = AGENT_LOOP_CONTRACT.toolTrace;

export const TOOL_TRACE_PREFIX = TRACE.prefix;
export const TOOL_TRACE_MAX_CHARS = TRACE.maxChars;

const STATUS_LABEL = TRACE.statusLabels;

function recordLine(record, index) {
  const envelope = record.resultEnvelope;
  const digest = toolArgsDigest(record.argsRedacted, TRACE.digest);
  const status = !envelope ? '' : envelope.status === 'ok' ? TRACE.statusMarks.ok : envelope.status === 'empty' ? TRACE.statusMarks.empty
    : fillTemplate(TRACE.statusMarks.error, { code: envelope.code || TRACE.errorCodeFallback });
  return fillTemplate(TRACE.lineTemplate, { index: index + 1, tool: record.toolId, digest, status }).trimEnd();
}

/** A heading and its calls, oldest first; when `maxChars` cuts the list the tail says "…等 N 次". */
function section(header, list, maxChars) {
  const lines = [];
  let used = header.length;
  for (let index = 0; index < list.length; index++) {
    const line = recordLine(list[index], index);
    const remaining = list.length - index;
    const tail = remaining > 1 ? TRACE.separator + fillTemplate(TRACE.moreTemplate, { count: remaining - 1 }) : '';
    if (used + 1 + line.length + (index + 1 < list.length ? tail.length : 0) > maxChars) {
      if (!lines.length) lines.push(line.slice(0, Math.max(TRACE.minFirstLineChars, maxChars - used - tail.length - 1)));
      lines.push(fillTemplate(TRACE.moreTemplate, { count: list.length - lines.length }));
      break;
    }
    lines.push(line);
    used += 1 + line.length;
  }
  const text = `${header}\n${lines.join(TRACE.separator)}`;
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}${TRACE.ellipsis}` : text;
}

const neverRan = ({ resultEnvelope: envelope }) => envelope?.status === 'error' && (envelope.meta?.executionStarted === false || envelope.meta?.denied === true);

/**
 * Render the trace text, or '' when there is nothing to replay. `unfinished` holds the calls that began and
 * left no result. They get a section of their own, as do the calls that never ran, and both keep their room
 * when a long list of finished calls is cut.
 */
export function buildToolTraceText(records = [], { status = 'cancelled', maxChars = TOOL_TRACE_MAX_CHARS, unfinished = [] } = {}) {
  const calls = list => (Array.isArray(list) ? list : []).filter(record => record && typeof record === 'object' && record.toolId);
  const all = calls(records), open = calls(unfinished);
  const done = all.filter(record => !neverRan(record)), skipped = all.filter(neverRan);
  if (!all.length && !open.length) return '';
  const label = Object.hasOwn(STATUS_LABEL, status) ? STATUS_LABEL[status] : STATUS_LABEL.cancelled;
  const extra = (template, list) => list.length ? `\n${section(fillTemplate(template, { count: list.length }), list, TRACE.extraMaxChars)}` : '';
  const rest = extra(TRACE.unfinishedTemplate, open) + extra(TRACE.notRunTemplate, skipped);
  const head = done.length ? section(fillTemplate(TRACE.headerTemplate, { prefix: TOOL_TRACE_PREFIX, label, count: done.length }), done, maxChars - rest.length)
    : fillTemplate(TRACE.plainHeaderTemplate, { prefix: TOOL_TRACE_PREFIX, label });
  return head + rest;
}

// What a call was about, for a person: the file it changed, or the first thing it was given.
const SHOWN_CALLS = 20, SHOWN_CHARS = 120;
function subjectOf({ toolId, argsRedacted: args = {} }) {
  const file = effectBinding(toolId, args);
  const first = file?.target || Object.values(args || {}).find(value => typeof value === 'string' && value.trim()) || '';
  const text = String(first).replace(/\s+/g, ' ').trim();
  return text.length > SHOWN_CHARS ? `${text.slice(0, SHOWN_CHARS)}…` : text;
}

/**
 * The same record for the user: each call that may have changed something, with what became of it, and how many
 * others only read. `state`: done, failed, or unknown when the call left no result or was cut off.
 */
export function toolTraceCalls(records = [], unfinished = []) {
  const effectOf = record => callEffect(record.toolId, record.argsRedacted || {}, getTool(record.toolId) || getMcpTool(record.toolId) || {});
  const changes = record => !['read', 'compute'].includes(effectOf(record));
  const ran = (Array.isArray(records) ? records : []).filter(record => record?.toolId && !neverRan(record));
  const open = (Array.isArray(unfinished) ? unfinished : []).filter(record => record?.toolId);
  const stateOf = ({resultEnvelope}) => {
    if (!resultEnvelope) return 'unknown';
    const {code,meta,status} = resultEnvelope;
    const ok = status === 'ok' || status === 'empty';
    const {hold} = toolSettlement({started:true,ok,code:interruptionCode({ok,code,meta}),
      status:meta?.operationStatus,uncertain:meta?.outcome==='uncertain'});
    return hold ? 'unknown' : ok ? 'done' : 'failed';
  };
  const actions = [...ran.filter(changes).map(record => [record, stateOf(record)]), ...open.filter(changes).map(record => [record, 'unknown'])];
  return { actions: actions.slice(0, SHOWN_CALLS).map(([record, state]) => ({ tool: record.toolId, subject: subjectOf(record), state })),
    more: Math.max(0, actions.length - SHOWN_CALLS), lookups: ran.filter(record => !changes(record)).length };
}

/** The trace of a run, read from its jsonl: `text` for the next turn, `calls` for the user. Null when no tool ran. */
export async function readToolTrace(context, { status = 'cancelled' } = {}) {
  if (!context?.runId || !context?.home) return null;
  const { records, unfinished } = await readRunInvocations(context.runId, { home: context.home });
  const text = buildToolTraceText(records, { status, unfinished });
  return text ? { text, calls: toolTraceCalls(records, unfinished) } : null;
}

export function buildToolTraceMessage(context, { text, calls }, { status = 'cancelled', agent = null } = {}) {
  return {
    id: randomUUID(),
    role: 'assistant',
    kind: 'tool-trace',
    content: text,
    blocks: normalizeMessageBlocks([], text),
    attachments: [],
    createdAt: new Date().toISOString(),
    metadata: { ...requestIdentity(context), ...(agent ? { agent } : {}), toolTrace: { status, calls } },
  };
}

/**
 * Puts the run's tool trace into its chat, inside a state transaction. When this
 * run already wrote an assistant message that stays in history (a partial image
 * reply), the trace is appended to it; a provider-failure message is filtered out
 * of history by contextFilters, so the trace becomes its own message next to it.
 * A run never gets a second trace. Returns the message that carries it, or null.
 */
export function attachToolTrace(state, context, trace, status) {
  const chat = trace && state.chats?.find(entry => entry.id === context.chatId);
  if (!chat) return null;
  let carrier = chat.messages.find(message => message.role === 'assistant' && message.metadata?.runId === context.runId
    && !isProviderFailureAssistantMessage(message));
  if (carrier) {
    if (!String(carrier.content || '').includes(TOOL_TRACE_PREFIX)) {
      carrier.content = `${carrier.content || ''}\n\n${trace.text}`.trim();
      carrier.blocks = normalizeMessageBlocks([], carrier.content);
      carrier.metadata = { ...carrier.metadata, toolTrace: { status, calls: trace.calls } };
    }
  } else {
    const profile = state.agentProfiles?.[chat.agentId];
    carrier = buildToolTraceMessage(context, trace, { status, agent: profile ? { id: profile.id || chat.agentId, name: profile.name || chat.agentId } : null });
    chat.messages.push(carrier);
  }
  chat.updatedAt = new Date().toISOString();
  refreshChatMemorySummary(chat);
  return carrier;
}

/** Persists the trace of a run that ended while Melo goes on. Null when nothing ran. */
export async function persistToolTrace(context, { status = 'cancelled' } = {}) {
  const trace = await readToolTrace(context, { status });
  if (!trace) return null;
  let carrier = null;
  await updateStateAtomically(state => { carrier = attachToolTrace(ensureSelectedEntities(state), context, trace, status); }, { home: context.home });
  return carrier;
}
