import { turnDelivery, turnLifecycle } from '../../shared/agent/turnLifecycle.js';
import { serverText } from '../shared/serverText.js';
import { createRequestContext, requestIdentity } from '../runtime/requestContext.js';
import { validateChatRequest, errorPayload } from '../services/chat/requestContract.js';
import { sendChatMessage } from '../services/chat/sendChatMessage.js';
import { sendJson, startSse, writeSseEvent, readJsonBody } from './transport.js';
import { beginSupplements, addSupplement, endSupplements } from '../services/chat/supplements.js';
import { getDesktopBootstrap } from '../services/desktop/bootstrap.js';
import { recordFailure } from '../runtime/failureCounters.js';
import { stopLiveCommand } from '../tools/liveCommand.js';

// The command has already committed. A failed page refresh may be retried,
// but must never turn a persisted reply into an interrupted chat request.
export async function chatResponse(receipt, { skipBootstrap } = {}, buildBootstrap = getDesktopBootstrap) {
  if (skipBootstrap) return receipt;
  try {
    return { ...receipt, bootstrap: await buildBootstrap() };
  } catch (error) {
    recordFailure('chat:bootstrap-after-commit', error);
    return { ...receipt, bootstrap: null, bootstrapError: { code: 'BOOTSTRAP_UNAVAILABLE' } };
  }
}

export async function handleChatRoutes(request, response, url) {
    if (url.pathname === '/api/chat/send' && request.method === 'POST') {
      const body = validateChatRequest(await readJsonBody(request));
      const abortController = new AbortController();
      const context = createRequestContext({ requestId: body.requestId, chatId: body.chatId, signal: abortController.signal });
      response.setHeader('x-request-id', context.requestId);
      response.setHeader('x-run-id', context.runId);
      const abortRequest = () => abortController.abort();
      request.once('aborted', abortRequest);
      response.once('close', () => {
        if (!response.writableFinished) {
          abortRequest();
        }
      });

      try {
        const payload = await sendChatMessage({
          ...body,
          replayOnly:request.headers?.['x-melo-replay-only'] != null,
          context,
          signal: abortController.signal,
        });
        if (!response.writableEnded) {
          sendJson(response, 200, await chatResponse(payload, body));
        }
      } catch (error) {
        if (abortController.signal.aborted) {
          response.destroy();
          return;
        }
        sendJson(response, error?.statusCode || 500, errorPayload(error, context));
      }
      return;
    }

    if (url.pathname === '/api/chat/command/stop' && request.method === 'POST') {
      const body = await readJsonBody(request);
      // A late click on a command that has finished is a harmless no-op.
      sendJson(response, 200, { stopped: stopLiveCommand(body?.chatId, body?.handle) });
      return;
    }

    // A supplement for the turn currently running in this chat (409 when none is).
    if (url.pathname === '/api/chat/supplement' && request.method === 'POST') {
      const body = await readJsonBody(request);
      let entry;
      try {
        entry = addSupplement(String(body?.chatId || ''), body?.content, {
          requestId: body?.requestId, supplementId: body?.supplementId, afterId: body?.afterId,
        });
      } catch (error) {
        if (error.code !== 'SUPPLEMENT_TOO_LONG') throw error;
        sendJson(response, error.statusCode, {code:error.code, error:error.message, maxChars:error.maxChars, limit:error.maxChars});
        return;
      }
      sendJson(response, entry ? 200 : 409, entry ? { id: entry.id } : { error: serverText('noActiveReply') });
      return;
    }

    if (url.pathname === '/api/chat/send/stream' && request.method === 'POST') {
      const body = validateChatRequest(await readJsonBody(request));
      const abortController = new AbortController();
      const context = createRequestContext({ requestId: body.requestId, chatId: body.chatId, signal: abortController.signal });
      response.setHeader('x-request-id', context.requestId);
      response.setHeader('x-run-id', context.runId);
      const abortRequest = () => abortController.abort();
      request.once('aborted', abortRequest);
      response.once('close', () => {
        if (!response.writableFinished) {
          abortRequest();
        }
      });

      const supplementRun = beginSupplements(body.chatId, context, body.content);
      const executionContext = supplementRun
        ? Object.freeze({...context,requestToolPolicy:supplementRun.access.bind()})
        : context;
      startSse(response);
      writeSseEvent(response, 'started', {
        ...requestIdentity(context),
        requestId: context.requestId,
      });

      try {
        const payload = await sendChatMessage({
          ...body,
          replayOnly:request.headers?.['x-melo-replay-only'] != null,
          context: executionContext,
          signal: abortController.signal,
          onDelta: async chunk => {
            writeSseEvent(response, 'delta', { ...requestIdentity(context), ...chunk });
          },
          onReasoningDelta: async chunk => {
            writeSseEvent(response, 'reasoning', { ...requestIdentity(context), ...chunk });
          },
          sseEmitter: (event, data) => {
            writeSseEvent(response, event, data);
          },
        });

        const unused = endSupplements(body.chatId, supplementRun);
        const result = await chatResponse(payload, body);
        const usedSupplementIds = result.assistantMessage?.metadata?.usedSupplementIds;
        const {decision} = turnLifecycle({
          action:'continuation', delivered:turnDelivery(result).delivered,
          saved:result.messageSaved === true && Array.isArray(usedSupplementIds),
          replayed:result.replayed === true, pending:false,
          current:result.requestId === supplementRun.requestId && context.home === supplementRun.home,
          requiresReview:result.assistantMessage?.metadata?.supplementRequiresReview !== false,
        });
        writeSseEvent(response, 'done', {
          ...requestIdentity(context), ...result,
          supplementRequiresReview: decision !== 'continue',
          unusedSupplements: unused.map(entry => entry.text), // legacy clients
          unusedSupplementIds: unused.map(entry => entry.id),
          usedSupplementIds: usedSupplementIds ?? [],
        });
        response.end();
      } catch (error) {
        if (abortController.signal.aborted) {
          writeSseEvent(response, 'aborted', {
            ...requestIdentity(context),
            ok: true,
          });
          response.end();
          return;
        }

        writeSseEvent(response, 'error', errorPayload(error, context));
        response.end();
      } finally {
        // A stopped or failed turn takes no supplements with it into the next one.
        endSupplements(body.chatId, supplementRun);
      }
      return;
    }

}
