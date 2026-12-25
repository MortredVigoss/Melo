import { interpretationModes, measuredReader } from './modes.js';
import { parseInterpretation } from './parse.js';
import { interpretationRequest } from './request.js';

const attention = (modes, name) => Object.values(modes).includes(name);

/**
 * Interpretation for a host behind the JSON bridge. `request` is what the host
 * sends over its own connection, null when nothing has to be read. `reading`
 * turns the reply into the object that every other operation accepts as
 * `interpretation`. Without a usable reply it still names the switches, so that
 * a missing reading leads to a question and never to a permission. `reader`
 * (`{ authMode, model }`) says who will read; without it every default is `rules`.
 */
export function interpretationOperation({ action, saved, override, reader, text = '', messages = [], attachments = {}, reply, skipped } = {}) {
  const modes = interpretationModes(saved, override, measuredReader(reader)), turn = { text, messages, attachments };
  if (action === 'modes') return { modes, decides: attention(modes, 'model'), compares: attention(modes, 'shadow') };
  if (action === 'request') return attention(modes, 'model') || attention(modes, 'shadow') ? interpretationRequest(turn) : null;
  if (action !== 'reading') throw Object.assign(new Error('Unknown interpretation action.'), { code: 'UNKNOWN_OPERATION' });
  if (!attention(modes, 'model')) return { modes };
  if (!String(text).trim() || skipped === true) return { modes, text, ok: false, skipped: true };
  return { modes, text, ...(typeof reply === 'string' ? parseInterpretation(reply, turn) : { ok: false, reason: 'REQUEST_FAILED' }) };
}
