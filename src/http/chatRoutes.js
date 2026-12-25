import { serverText } from '../shared/serverText.js';
import { validateChatRequest, errorPayload } from '../services/chat/requestContract.js';
import { startChatRun } from '../services/chat/liveChatRun.js';
import { sendJson, readJsonBody } from './transport.js';
import { streamRun, whenClientLeaves } from './runStream.js';
import { addSupplement } from '../services/chat/supplements.js';
import { getDesktopBootstrap } from '../services/desktop/bootstrap.js';
import { recordFailure } from '../runtime/failureCounters.js';
import { liveRunsFor } from '../runtime/liveRuns.js';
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
    // One answer in one response. Its caller cannot come back for the result, so the turn ends with the connection.
    if (url.pathname === '/api/chat/send' && request.method === 'POST') {
      const body = validateChatRequest(await readJsonBody(request));
      const run = startChatRun(body, { replayOnly: request.headers?.['x-melo-replay-only'] != null, interactive: false });
      response.setHeader('x-request-id', run.requestId);
      response.setHeader('x-run-id', run.runId);
      const leave = whenClientLeaves(request, response, () => liveRunsFor().stop({ runId: run.runId }));
      const { result, error, stopped } = await run.done;
      leave();
      if (error && stopped) response.destroy();
      else if (error) sendJson(response, error?.statusCode || 500, errorPayload(error, run));
      else if (!response.writableEnded) sendJson(response, 200, await chatResponse(result, body));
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

    // The turn belongs to the service; this response only shows it (docs/background-runs-20261225.md).
    // Sending the same request again, or GET /api/runs/stream, shows it from any other window.
    if (url.pathname === '/api/chat/send/stream' && request.method === 'POST') {
      const body = validateChatRequest(await readJsonBody(request));
      const run = startChatRun(body, { replayOnly: request.headers?.['x-melo-replay-only'] != null });
      await streamRun(run, { request, response, present: result => chatResponse(result, body) });
      return;
    }

}
