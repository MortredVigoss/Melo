import { completionSummary } from '../../../../shared/agent/completion.js';
import { runtimeMessage } from '../../../../shared/agent/runtimeMessages.js';
import { choicesAsText } from '../../../../shared/agent/choices.js';
import { startGoal, goalReply } from '../../../../shared/agent/goal.js';
// Chat execution graph — `finalize` node (architecture B2, 2026-10-20).
// Mechanical move out of chatExecutionRunner.js: the body below is the
// original node body, unchanged except for one indentation level. The
// runner-scoped bindings it closed over arrive through the turn object and
// are destructured under their original names; none is reassigned inside the
// node (checked by scope analysis before the move), so this is equivalent to
// the closure it replaces.
import { summarizePricedUsage, uniqueModelReceipts } from '../../../runtime/usage.js';
import { GRAPH_END } from '../../../agentGraph.js';
import { normalizeAssistantReplyForConversation } from '../../../domain/message/messageBlocks.js';
import { extractVizSpec } from '../../viz/vizSpec.js';
import { extractCitations } from '../../viz/citation.js';

// ── finalize ───────────────────────────────────────────────────────────
// Turns the finished answer into the stored message. It asks no model: what the answer could not settle, and
// what the reviewer of a high-risk answer objects to, is known by now and is added to the text here.
export function createFinalizeNode(turn) {
  const { config, isRemoteChannel, latestUserMessage, modelResponses, signal, sseEmitter } = turn;
  return async function finalize(graphState) {
    sseEmitter?.('execution_event', { kind: 'pipeline', id: 'reply:format', messageId: 'stage.format', status: 'running', outputMessageId: 'output.format' });
    const channelKind = isRemoteChannel ? 'remote' : 'desktop';
    // The host's notes about the answer (open point, action not performed, review) are part of the message that is
    // stored, and are added here only. A reply written without the tool loop brings none of its own; its marker
    // still must not reach the user as it is written.
    const finalReplyText = typeof graphState.goalReplyForText === 'function' ? graphState.goalReplyForText(graphState.reply)
      : goalReply(startGoal(latestUserMessage), graphState.reply, config.replyLanguage);

    // Demon viz-spec extraction:
    //   - Runs BEFORE normalization so the `<viz-spec>` trailer never
    //     leaks through the markdown strip passes or ends up in the
    //     message history.
    //   - Never attaches a viz on remote channels — `isRemoteChannel`
    //     forces extractVizSpec to strip-only mode. New requests also
    //     use strip-only mode while Demon authoring is retired.
    const preNormalizeText = finalReplyText || graphState.reply || '';
    const vizExtraction = extractVizSpec(preNormalizeText, { enabled: false, isRemoteChannel });

    // Source-citation extraction:
    //   - Runs on the text AFTER legacy viz trailer
    //     removal so a viz block can't accidentally be parsed as cite.
    //   - On remote channels, every `<cite>` tag is collapsed to its
    //     inner quote text — TG/DC has no side drawer to open.
    //   - On desktop, the tags are kept (re-emitted in canonical form)
    //     so the frontend can render inline pills.
    const citationExtraction = extractCitations(
      vizExtraction.text,
      { isRemoteChannel },
    );
    const textForNormalization = citationExtraction.text;

    const rawNormalized = normalizeAssistantReplyForConversation(
      textForNormalization,
      { channelKind },
    );

    // Guard: if the model returned an empty or blank response, substitute a
    // safe fallback so the user never sees a silent blank message bubble.
    const normalizedReply =
      rawNormalized.content.trim()
        ? rawNormalized
        : normalizeAssistantReplyForConversation(
            runtimeMessage('empty', config.replyLanguage),
            { channelKind },
          );

    // Attach the parsed viz to the normalized reply so sendChatMessage
    // can persist it on the assistantMessage. `null` when no viz was
    // emitted or the channel blocks visualizations.
    normalizedReply.viz = vizExtraction.viz || null;

    // Same for source citations (NotebookLM pins). Remote channels never
    // get citations — they are either empty (tags collapsed to text
    // before arriving here) or dropped for safety.
    normalizedReply.citations = isRemoteChannel
      ? []
      : citationExtraction.citations || [];
    // Retain the verified source form without changing existing channel renderers.
    if (textForNormalization.trim() !== normalizedReply.content) {
      normalizedReply.canonicalReply = textForNormalization.trim();
    }

    // G-1d slice 2: forward accumulated tool metadata (set by the
    // tool-loop node above) onto the normalized reply.  sendChatMessage
    // does the conditional spread onto the persisted assistantMessage —
    // empty / absent arrays produce no `toolResults` key on the message.
    normalizedReply.completion = graphState.completionForReply?.(preNormalizeText);
    if (normalizedReply.completion?.outcome) normalizedReply.completion.summary = completionSummary(normalizedReply.completion, latestUserMessage, config.replyLanguage);
    // What the user can tap: the answers to a question, or what they may want to send next (shared/agent/choices.js).
    normalizedReply.choices = graphState.choices || (turn.suggestNext ? graphState.suggestionsFor?.(normalizedReply.completion?.outcome) : null) || null;
    if (graphState.work) normalizedReply.work = graphState.work;
    normalizedReply.memoryUsage = graphState.memoryUsage || [];
    if (graphState.team) normalizedReply.team = graphState.team;
    if (Array.isArray(graphState.toolResults) && graphState.toolResults.length > 0) {
      normalizedReply.toolResults = graphState.toolResults;
    }
    if (graphState.toolChain) normalizedReply.toolChain = graphState.toolChain;
    // Budget diagnostics (audit L4): the background pre-compaction follows
    // the history window this turn actually had, not the nominal one.
    if (graphState.promptDiagnostics) normalizedReply.promptDiagnostics = graphState.promptDiagnostics;
    if (signal?.aborted && !graphState.limitFallback) throw signal.reason || new Error('Request aborted');
    if (modelResponses.length) {
      normalizedReply.modelResponses = uniqueModelReceipts(modelResponses);
      normalizedReply.usage = summarizePricedUsage(normalizedReply.modelResponses, config.modelPricing);
    }
    sseEmitter?.('execution_event', { kind: 'pipeline', id: 'reply:format', status: 'completed', outputMessageId: 'output.formatted' });
    // In a voice call the answers are heard, not tapped.
    sseEmitter?.('reply_text', { text: turn.voiceTurn ? choicesAsText(normalizedReply.content, normalizedReply.choices, { spoken: true }) : normalizedReply.content, final: true });

    return {
      normalizedReply,
      next: GRAPH_END,
    };
  };
}
