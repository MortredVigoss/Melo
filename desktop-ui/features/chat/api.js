import { currentLanguage, t } from '../../i18n.js';
// Chat requests (architecture plan P2c, 2026-10-19): the only requests the
// chat feature makes. createChatApi(api) wraps app.js's shared api() (same
// URLs and bodies as before the move); the reply stream and the supplement
// go straight to fetch, as they always did: streamApi is the SSE client for
// /api/chat/send/stream (`done` resolves; `error` or a missing `done` reject
// with chatStreamError; `aborted` rejects with an AbortError), moved out of
// desktop-ui/app.js byte-for-byte. joinRun reads the same events of a run that
// goes on in the background service (GET /api/runs/stream).
import { chatStreamError, matchesTurnEvent } from './turnPresentation.js';

export function createChatApi(api) {
  return {
    // New chat with the composer's new-chat selection.
    createChat: body => api('/api/chats', { method: 'POST', body }),
    // The chat-side Agent picker (and other per-chat patches).
    updateChat: (chatId, patch) => api('/api/chats/update', { method: 'POST', body: { chatId, patch } }),
    // A video's study notes saved as a knowledge artifact.
    saveArtifact: body => api('/api/artifacts', { method: 'POST', body }),
    // A stopped or failed reply silences the TTS it started.
    clearSpeechQueue: () => api('/api/tts/queue-clear', { method: 'POST', body: {} }),
    stopSpeech: () => api('/api/tts/speak-stop', { method: 'POST', body: {} }),
    // Live voice call: the sentences a reply reads aloud, and one sentence in the Agent's voice.
    saveLiveExchange: (body, signal) => api('/api/voice-call/exchange', { method: 'POST', body, signal }),
    voiceCallSpeechPlan: (body, signal) => api('/api/voice-call/speech-plan', { method: 'POST', body, signal }),
    voiceCallSpeech: (body, signal) => api('/api/voice-call/speech', { method: 'POST', body, signal }),
    // The service owns the run: leaving the stream does not end it, this does.
    stopRun: ({ chatId, requestId }) => api('/api/runs/stop', { method: 'POST', body: { chatId, requestId } }),
    stopCommand: (chatId, handle) => api('/api/chat/command/stop', { method: 'POST', body: { chatId, handle } }),
    // A supplement for the running reply; the caller reads response.ok.
    postSupplement: (chatId, content, requestId, supplementId, afterId) => fetch('/api/chat/supplement', { method: 'POST', headers: { 'content-type': 'application/json', 'x-melo-interface-language': currentLanguage() }, signal: AbortSignal.timeout(15000), body: JSON.stringify({ chatId, content, requestId, supplementId, afterId }) }),
  };
}

function parseEventStreamBlock(block) {
  const lines = block
    .split(/\r?\n/)
    .map(line => line.trimEnd());
  let event = 'message';
  const dataLines = [];

  for (const line of lines) {
    if (!line || line.startsWith(':')) {
      continue;
    }

    if (line.startsWith('event:')) {
      event = line.slice(6).trimStart() || event;
      continue;
    }

    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    }
  }

  if (!dataLines.length) {
    return null;
  }

  const raw = dataLines.join('\n').trim();
  if (!raw) {
    return null;
  }

  try {
    return {
      event,
      payload: JSON.parse(raw),
    };
  } catch {
    if (event === 'done') return null;
    return {
      event,
      payload: { value: raw },
    };
  }
}

// The server sends done before it closes the HTTP response. Let the browser
// finish that response even when done and EOF arrive in separate packets.
// Ignore late bytes/errors and bound cleanup if the peer never closes.
async function drainDeliveredStream(reader, deferred) {
  const guard = setTimeout(() => { void reader.cancel().catch(() => {}); }, deferred ? 2000 : 250);
  if (deferred) guard.unref?.();
  try {
    while (!(await reader.read()).done) { /* no events after delivery */ }
  } catch { /* the request has already completed */ }
  finally {
    clearTimeout(guard);
    reader.releaseLock();
  }
}

// Restrict the translation to transport failures. Explicit server
// errors and client rendering errors keep their own codes.
function transportError(error, signal) {
  if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') return error;
  if (signal?.aborted) return new DOMException('The request was stopped.', 'AbortError');
  return chatStreamError({code:'STREAM_INTERRUPTED'}, t);
}

async function streamApi(path, options = {}) {
  const response = await fetch(path, {
    method: options.method || 'GET',
    headers: {
      'content-type': 'application/json', 'x-melo-interface-language': currentLanguage(),
      ...(options.headers || {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: options.signal,
  }).catch(error => { throw transportError(error, options.signal); });

  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw chatStreamError(payload, t);
  }

  if (!response.body) {
    throw transportError(null, options.signal);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let delivered = false;
  const turn = options.turn ? {...options.turn} : {requestId:options.body?.requestId, chatId:options.body?.chatId};

  try {
    while (true) {
      let packet;
      try { packet = await reader.read(); }
      catch (error) { throw transportError(error, options.signal); }
      const { done, value } = packet;
      if (done) {
        break;
      }

      buffer += decoder.decode(value, { stream: true });

      while (true) {
        const separatorIndex = buffer.search(/\r?\n\r?\n/);
        if (separatorIndex === -1) {
          break;
        }

        const block = buffer.slice(0, separatorIndex);
        const separatorLength = buffer.startsWith('\r\n\r\n', separatorIndex) ? 4 : 2;
        buffer = buffer.slice(separatorIndex + separatorLength);

        const message = parseEventStreamBlock(block);
        if (!message || !matchesTurnEvent(turn, message.event, message.payload)) continue;
        if (message.event === 'started') turn.runId = message.payload.runId;

        if (message.event === 'done') {
          const payload = message.payload;
          // Delivery precedes painting. Even a rejected async view callback
          // cannot undo a committed turn or cause another paid request.
          delivered = true;
          try { Promise.resolve(options.onEvent?.(message)).catch(() => {}); }
          catch { /* caller still applies the committed bootstrap */ }
          return payload;
        }
        options.onEvent?.(message);
        if (message.event === 'error') {
          throw chatStreamError(message.payload, t);
        } else if (message.event === 'aborted') {
          throw new DOMException('The request was stopped.', 'AbortError');
        }
      }
    }

    throw transportError(null, options.signal);
  } finally {
    if (delivered) {
      // Interactive views may paint a committed result immediately.
      // Other callers get a closed or cancelled response before return.
      const draining = drainDeliveredStream(reader, options.deferDrain);
      if (!options.deferDrain) await draining;
    } else {
      try { await reader.cancel(); } catch {}
      reader.releaseLock();
    }
  }
}

/** Reads a run from its start: what happened so far, then what follows. Resolves and rejects like streamApi. */
function joinRun({ chatId, requestId }, { signal, onEvent }) {
  return streamApi(`/api/runs/stream?${new URLSearchParams({ chatId, requestId })}`, { deferDrain: true, headers: {'x-melo-text-stream':'revisions-v1'}, turn: { chatId, requestId }, signal, onEvent });
}

export { parseEventStreamBlock, streamApi, joinRun };
