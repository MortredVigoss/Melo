// A chat turn as a run of the background service (runtime/liveRuns.js): it is
// started by a message and goes on without the window that sent it.
import { turnDelivery, turnLifecycle } from '../../../shared/agent/turnLifecycle.js';
import { createRequestContext, requestIdentity } from '../../runtime/requestContext.js';
import { liveRunsFor } from '../../runtime/liveRuns.js';
import { chatRequestFingerprint, requestError } from './requestContract.js';
import { sendChatMessage } from './sendChatMessage.js';
import { beginSupplements, endSupplements } from './supplements.js';

// The part of a finished turn a window needs beside the saved reply. `unused` supplements go back to the composer.
function supplementReceipt(result, supplementRun, unused, context) {
  const usedSupplementIds = result.assistantMessage?.metadata?.usedSupplementIds;
  const { decision } = turnLifecycle({
    action:'continuation', delivered:turnDelivery(result).delivered,
    saved:result.messageSaved === true && Array.isArray(usedSupplementIds),
    replayed:result.replayed === true, pending:false,
    current:result.requestId === supplementRun.requestId && context.home === supplementRun.home,
    requiresReview:result.assistantMessage?.metadata?.supplementRequiresReview !== false,
  });
  return {
    supplementRequiresReview: decision !== 'continue',
    unusedSupplements: unused.map(entry => entry.text), // legacy clients
    unusedSupplementIds: unused.map(entry => entry.id),
    usedSupplementIds: usedSupplementIds ?? [],
  };
}

/**
 * Starts the turn of a validated chat request and returns its run at once. The
 * same request sent again while it runs returns the run that is already going on.
 *
 * `interactive`: a window can show questions of the turn. They then wait for the
 * user without a limit, also while no window is open.
 */
export function startChatRun(body, { replayOnly = false, interactive = true, send = sendChatMessage } = {}) {
  const controller = new AbortController();
  const base = createRequestContext({ requestId: body.requestId, chatId: body.chatId, signal: controller.signal });
  const runs = liveRunsFor(base.home);
  const fingerprint = chatRequestFingerprint(body);
  const running = runs.find({ chatId: body.chatId, requestId: base.requestId });
  if (running && !running.outcome) {
    // Only a window can join a run; the caller of a single response would end it by leaving.
    if (!interactive) throw requestError('REQUEST_IN_PROGRESS', 'This request is still running. Wait for its result; do not start it again.', 409);
    if (running.fingerprint !== fingerprint) throw requestError('REQUEST_ID_CONFLICT', 'This requestId belongs to different content.', 409);
    return running;
  }
  const live = runs.open({
    runId: base.runId, requestId: base.requestId, chatId: body.chatId, fingerprint, title: body.content || body.attachments?.[0]?.name || '',
    language: base.interfaceLanguage, notify: interactive, limited: true, stop: reason => controller.abort(reason),
  });
  live.run.voiceTurn = body.voiceTurn === true;
  let work = null;
  const context = Object.freeze({ ...base, onWork: turn => { work = turn; },
    ...(interactive ? { waitsForUser: { waiting: live.waiting, answered: live.answered } } : {}) });
  const identity = requestIdentity(context);
  live.emit('started', { ...identity, requestId: context.requestId });

  async function perform() {
    const supplementRun = interactive ? beginSupplements(body.chatId, context, body.content) : null;
    try {
      const result = await send({
        ...body, replayOnly, signal: controller.signal,
        context: supplementRun ? Object.freeze({ ...context, requestToolPolicy: supplementRun.access.bind() }) : context,
        ...(interactive ? {
          onDelta: async chunk => live.emit('delta', { ...identity, ...chunk }),
          onReasoningDelta: async chunk => live.emit('reasoning', { ...identity, ...chunk }),
          sseEmitter: live.emit,
        } : {}),
      });
      if (!supplementRun) return { result };
      const unused = endSupplements(body.chatId, supplementRun);
      const { outcome } = turnDelivery(result);
      return { result: { ...result, ...supplementReceipt(result, supplementRun, unused, context) }, failed: outcome === 'failed', partial: outcome === 'partial',
        needsUser: result.assistantMessage?.choices?.kind === 'question' };
    } catch (error) {
      // The run is over when its work is, not when the stop was heard.
      await work?.catch(() => {});
      return { error };
    } finally {
      // A stopped or failed turn takes no supplements with it into the next one.
      if (supplementRun) endSupplements(body.chatId, supplementRun);
    }
  }
  perform().then(live.finish);
  return live.run;
}
