import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { questionOf } from '../../../shared/agent/choices.js';
import { TOOL_TRACE_PREFIX } from './toolTraceReplay.js';
import { readFile, rm } from 'node:fs/promises';
import { atomicWriteJson } from '../../storage.js';
import { resumedWork } from '../../../shared/agent/askUser.js';

// What a turn had done before it asked the user something (shared/agent/askUser.js), one file per conversation:
//   <home>/desktop/pending-questions/<chatId>.json
// It is written before the question is saved and read by the next turn of that conversation, today or after a
// restart. The question itself is part of the message. A record whose message is gone (another branch, a
// restored backup) is not used. It stays on this computer: another device goes on from the words alone.
const fileOf = (home, chatId) => /^[A-Za-z0-9_-]{1,200}$/.test(String(chatId)) ? join(home, 'desktop', 'pending-questions', `${chatId}.json`) : null;

export async function savePendingWork(home, chatId, record) {
  const path = fileOf(home, chatId);
  if (path) await atomicWriteJson(path, record);
}

export async function clearPendingWork(home, chatId) {
  const path = fileOf(home, chatId);
  if (path) await rm(path, { force: true });
}

// Only the final opaque, local scope is persisted. A profile id survives
// an in-place edit, so bind its actual principal too. An OAuth refresh
// for the same account must not be mistaken for a different account.
export function pendingWorkScope({ chat, agentId, agent, connection, capabilityScope, location, project, audience, grants = [] }) {
  const principal = connection.authMode === 'codex' ? connection.accountId : connection.apiKey;
  if (['api-key','codex'].includes(connection.authMode) && !principal) return '';
  const identity = ['recipient-v2', principal || null, chat.id, chat.projectId, agentId, audience, chat.contextArtifactIds, project?.knowledgeIds, project?.workspacePath,
    connection.activeLlmProfileId, connection.authMode, connection.apiProtocol, connection.baseUrl, connection.model,
    capabilityScope?.legacy, capabilityScope?.capabilities, capabilityScope?.allowedToolIds,
    agent?.contextSources, agent?.enabledMcpServerIds, agent?.enabledConnectorIds, location !== false, [...grants].sort()];
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

// The answering user message is already committed. Match its direct parent
// against that snapshot, then wait for model routing to select the recipient.
export async function readPendingWork(home, chat, answerId) {
  const answer = chat.messages.at(-1);
  if (!answerId || answer?.id !== answerId || answer.role !== 'user') return null;
  // A local provider failure leaves a user row and an error row. Only
  // skip a matched pair on an exact text retry, never a synced answer,
  // attachment change, or a failed turn from a different sender.
  let index = chat.messages.length - 2;
  const previous = () => {
    while (index >= 0) {
      const row = chat.messages[index--];
      if (row.role !== 'assistant' || (row.kind !== 'tool-trace' && !row.content?.startsWith?.(TOOL_TRACE_PREFIX))) return row;
    }
    return null;
  };
  let parent = previous();
  while (parent?.role === 'assistant' && parent.metadata?.executionError) {
    const prior = previous();
    if (prior?.role !== 'user' || !prior.metadata?.runId || prior.metadata.runId !== parent.metadata.runId ||
        prior.content !== answer.content || prior.attachments?.length || answer.attachments?.length ||
        prior.senderId !== answer.senderId) return null;
    parent = previous();
  }
  if (!questionOf(parent) || !parent.id) return null;
  const path = fileOf(home, chat.id);
  if (!path) return null;
  let record;
  try { record = JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') console.warn('[question.work] unreadable pending record', error.code || error.name);
    return null;
  }
  if (record?.version !== 1 || record.messageId !== parent.id) return null;
  return scope => resumedWork(record, { scope, questionId: parent.id });
}
