import { randomUUID } from 'node:crypto';
import { redactSecretsInText } from './secretRedaction.js';

const active = new Map();
const WINDOW = 4096;

// The handle belongs to one execution, even if a provider reuses a call ID later.
export function stopLiveCommand(chatId, handle) {
  const entry = active.get(handle);
  if (!entry || entry.chatId !== chatId) return false;
  entry.stop();
  return true;
}

export function openLiveCommand({ chatId, callId, emit, stop }) {
  const handle = randomUUID();
  const streams = new Map();
  let tail = '', timer, dirty = false;
  const send = (event, data = {}) => emit(event, { chatId, callId, handle, ...data });
  const flush = () => {
    clearTimeout(timer);
    timer = null;
    if (dirty) send('tool_output', { text: tail });
    dirty = false;
  };
  const line = text => {
    tail = (tail + redactSecretsInText(text) + '\n').slice(-WINDOW);
    dirty = true;
  };
  active.set(handle, { chatId, stop });
  send('command_started');
  return {
    append(chunk, channel = 'stdout') {
      let partial = streams.has(channel) ? streams.get(channel) : '';
      const lines = String(chunk).split(/[\r\n]/);
      for (const [index, value] of lines.entries()) {
        // An oversized line is omitted whole, so a clipped secret suffix cannot escape redaction.
        if (partial !== null) partial = partial.length + value.length <= 8192 ? partial + value : null;
        if (index < lines.length - 1) { line(partial ?? '…'); partial = ''; }
      }
      streams.set(channel, partial);
      if (!timer && dirty) { timer = setTimeout(flush, 90); timer.unref?.(); }
    },
    close() {
      active.delete(handle);
      for (const partial of streams.values()) {
        if (partial === null) line('…');
        else if (partial) line(partial);
      }
      flush();
      send('command_finished');
    },
  };
}
