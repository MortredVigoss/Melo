import { completionSummary } from '../../../../shared/agent/completion.js';
import { runtimeMessage } from '../../../../shared/agent/runtimeMessages.js';
import { startGoal, stopGoal, goalReply } from '../../../../shared/agent/goal.js';
// Chat execution graph — `finalize` node (architecture B2, 2026-10-20).
// Mechanical move out of chatExecutionRunner.js: the body below is the
// original node body, unchanged except for one indentation level. The
// runner-scoped bindings it closed over arrive through the turn object and
// are destructured under their original names; none is reassigned inside the
// node (checked by scope analysis before the move), so this is equivalent to
// the closure it replaces.
import { summarizePricedUsage } from '../../../runtime/usage.js';
import { GRAPH_END } from '../../../agentGraph.js';
import { normalizeAssistantReplyForConversation } from '../../../domain/message/messageBlocks.js';
import { extractVizSpec } from '../../viz/vizSpec.js';
import { extractCitations } from '../../viz/citation.js';
import { intentRequiresVerification } from '../../../retrieval/intentRouter.js';
import { parseUncertaintyMarker, verifyUncertainClaim, applyVerificationToReply } from '../../../retrieval/selfVerification.js';

// ── finalize ───────────────────────────────────────────────────────────
// Combines the old parse-uncertainty / verify-uncertain-claim /
// normalize-reply nodes.
//
// Verification sees fresh tool evidence and stays enabled for all channels.
export function createFinalizeNode(turn) {
  const { background, config, createReply, env, isRemoteChannel, latestUserMessage, modelOverrides, modelResponses, signal, sseEmitter } = turn;
  return async function finalize(graphState) {
    sseEmitter?.('execution_event', { kind: 'pipeline', id: 'reply:format', messageId: 'stage.format', status: 'running', outputMessageId: 'output.format' });
    const channelKind = isRemoteChannel ? 'remote' : 'desktop';
    const parsed = parseUncertaintyMarker(graphState.reply);
    const shouldVerify =
      !graphState.skipVerification && parsed.hasMarker &&
      intentRequiresVerification(graphState.classification || graphState.intent);

    if (env.MELO_VERIFY_DEBUG === '1') {
      process.stdout.write(
        `[verify] intent=${graphState.intent} hasMarker=${parsed.hasMarker} source=${parsed.source} background=${background}\n`,
      );
    }

    let finalReplyText = parsed.cleanReply;
    let verificationRecord = null;
    let failedClaimState = null;
    const publishClaimVerdict = verdict => {
      const outputMessageId = { VERIFIED: 'output.claimVerified', CORRECTED: 'output.claimCorrected', UNVERIFIED: 'output.claimUnverified' }[verdict];
      if (outputMessageId) sseEmitter?.('execution_event', { kind: 'pipeline', id: 'claim:verdict', module: 'compute', messageId: 'stage.claimCheck', status: verdict === 'UNVERIFIED' ? 'failed' : 'completed', outputMessageId });
    };

    // The completion check already judged this exact claim against the turn's
    // observations (shared goal check, `claimReview`); only a claim no check
    // has seen still gets its own request.
    const checked = graphState.claimReview?.claim === parsed.uncertainClaim ? graphState.claimReview : null;
    // The check reads this turn's observations only. A claim it could not verify may still rest on
    // the memory, knowledge or project context the answer drew on, which only the verifier reads:
    // with such context an unverified verdict goes on to the verifier, as it did before the two
    // were merged (2026-11-10 review; otherwise such answers gained a false "could not verify" note).
    const contextBlocks = [graphState.memoryContext, graphState.dynamicContext, graphState.projectContext];
    // An answer delivered at a limit (`verifyWithoutRequest`) follows the same rule with what it has: the
    // allowance is over, so no request of its own is made. Its claim keeps the verdict of the delivery
    // check, and a claim no check judged is marked as not verified.
    const offline = graphState.verifyWithoutRequest === true;
    const reviewed = checked && (offline || checked.verdict !== 'UNVERIFIED' || !contextBlocks.some(block => typeof block === 'string' && block.trim())) ? checked : null;
    if (shouldVerify) {
      const verification = reviewed ? { verdict: reviewed.verdict, correction: reviewed.correction, originalClaim: reviewed.originalClaim, evidenceId: reviewed.evidenceId, reason: 'completion-check' }
        : offline ? { verdict: 'UNVERIFIED', correction: '', originalClaim: '', evidenceId: '', reason: 'limit-delivery' } : await verifyUncertainClaim({
        userMessage: latestUserMessage,
        assistantReply: parsed.cleanReply,
        uncertainClaim: parsed.uncertainClaim,
        contextBlocks,
        toolEvidence: graphState.toolEvidence || [],
        config: { ...config, apiKey: modelOverrides.apiKey, baseUrl: modelOverrides.baseUrl, ...turn.answerConnection },
        model: modelOverrides.verifier || turn.answerConnection?.model ||
          modelOverrides.model || graphState.activeAgentProfile.model || config.model,
        signal,
        _createReply: createReply,
      });

      if (env.MELO_VERIFY_DEBUG === '1') {
        process.stdout.write(
          `[verify] verdict=${verification.verdict} reason=${verification.reason}\n`,
        );
      }

      if (verification.verdict === 'UNVERIFIED') {
        // The standalone verifier follows the same rule as the goal checker:
        // record the failed claim and withhold unsupported text, without another
        // model request. The callback updates the host's completion receipt too.
        graphState.rejectClaimForReply?.();
        failedClaimState = stopGoal(startGoal(latestUserMessage), 'GOAL_CLAIM_UNVERIFIED');
        finalReplyText = goalReply(failedClaimState, parsed.cleanReply, config.replyLanguage);
      } else finalReplyText = applyVerificationToReply(parsed.cleanReply, verification, { channelKind });
      // What became of the sentence the answer flagged as uncertain is part of the run's record. It changed the
      // reply (a correction, or a "could not verify" note) and the task space showed nothing about it.
      publishClaimVerdict(verification.verdict);

      // Persist CORRECTED verdicts so future turns can recall past mistakes.
      // UNVERIFIED is not stored — it carries no actionable information.
      if (verification.verdict === 'CORRECTED' && verification.correction) {
        verificationRecord = {
          verdict: verification.verdict,
          claim: parsed.uncertainClaim,
          correction: verification.correction,
        };
      }
    }
    // The shared delivery boundary may already have withdrawn the entire draft,
    // including its marker. The check still happened: retain its real outcome in
    // the execution panel without restoring the text or sending another request.
    if (!shouldVerify && !parsed.hasMarker && graphState.claimReview) publishClaimVerdict(graphState.claimReview.verdict);

    // What a delivery at a limit adds after an answer that was already written (what is missing, how to
    // continue). It comes after the verdict so that the marker was still on the answer's last line above.
    if (typeof graphState.replyNotes === 'string' && graphState.replyNotes.trim()) finalReplyText = [finalReplyText, graphState.replyNotes].filter(part => String(part || '').trim()).join('\n\n');
    if (failedClaimState) finalReplyText = goalReply(failedClaimState, finalReplyText, config.replyLanguage);
    // The final persistence boundary runs after claim edits and delivery notes:
    // neither may restore a candidate the goal check rejected. The shared helper
    // is pure and idempotent; it never adds a provider request.
    if (typeof graphState.goalReplyForText === 'function') finalReplyText = graphState.goalReplyForText(finalReplyText);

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
    normalizedReply.completion = graphState.completionForReply?.(preNormalizeText, normalizedReply.citations);
    if (normalizedReply.completion?.outcome) normalizedReply.completion.summary = completionSummary(normalizedReply.completion, latestUserMessage, config.replyLanguage);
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
      normalizedReply.modelResponses = modelResponses;
      normalizedReply.usage = summarizePricedUsage(modelResponses, config.modelPricing);
    }
    sseEmitter?.('execution_event', { kind: 'pipeline', id: 'reply:format', status: 'completed', outputMessageId: 'output.formatted' });
    sseEmitter?.('reply_text', { text: normalizedReply.content, final: true });

    return {
      normalizedReply,
      verificationRecord,
      next: GRAPH_END,
    };
  };
}
