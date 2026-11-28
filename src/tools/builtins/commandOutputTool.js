/**
 * Built-in tool: command_output
 *
 * Reads the full output of an earlier `bash` command in this conversation when
 * the bash result had to be shortened to its beginning and end (coding plan
 * 2026-11-28, P0-2). The output lives in Melo's own command logs
 * (`src/tools/commandLog.js`), one directory per conversation; an id from another
 * conversation reads nothing. Nothing is run and nothing outside those logs is
 * read, so the tool asks for no approval. Like the command that produced the
 * output, it needs the agent's permission to run commands.
 */
import { readCommandLog } from '../commandLog.js';

// One window stays inside the 8,000 characters a tool result may take.
const WINDOW_CHARS = 7_400;
const DEFAULT_LINES = 200;
const MAX_LINES = 2_000;

function positiveInteger(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

export const commandOutputTool = {
  id: 'command_output',
  name: 'Command output',
  description:
    'Read lines from the full output of an earlier bash command in this conversation. ' +
    'Use it when a bash result says its output was shortened and names an id. ' +
    'Lines are numbered from 1: pass start_line (and optionally end_line), or tail_lines for the last lines. ' +
    'Without either, the first 200 lines are returned. The result says where the next window starts.',
  category: 'system',
  effect: 'read',
  requiresPermission: false,
  isConcurrencySafe: true,
  capability: 'runCommands',
  uiModule: 'tools',
  inputKeys: ['id'],
  parametersSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The id the shortened bash result named.' },
      start_line: { type: 'integer', minimum: 1, description: 'First line to return (1-based).' },
      end_line: { type: 'integer', minimum: 1, description: 'Last line to return; at most 2000 lines after start_line.' },
      tail_lines: { type: 'integer', minimum: 1, maximum: MAX_LINES, description: 'Return this many lines from the end instead.' },
    },
    required: ['id'],
  },
  examples: [{ id: 'mabc123-0123456789ab', tail_lines: 120 }],

  async run(args = {}, context = {}) {
    const { meloHome, chatId } = context;
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    if (!id) return { ok: false, output: 'id is required: the id a shortened bash result named.', error: 'INVALID_ARGS', meta: { executionStarted: false } };
    const text = meloHome ? await readCommandLog({ home: meloHome, chatId, id }) : null;
    if (text === null) {
      return { ok: false, output: `No saved output with id "${id}" in this conversation. Saved outputs are kept for 7 days, the newest 40 per conversation.`,
        error: 'NOT_FOUND', meta: { executionStarted: false } };
    }
    const lines = text.split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    const total = lines.length;
    const tail = positiveInteger(args.tail_lines);
    let first = tail ? Math.max(1, total - Math.min(tail, MAX_LINES) + 1) : (positiveInteger(args.start_line) || 1);
    first = Math.min(first, Math.max(1, total));
    const requestedLast = tail ? total : (positiveInteger(args.end_line) || first + DEFAULT_LINES - 1);
    const last = Math.min(total, Math.max(first, Math.min(requestedLast, first + MAX_LINES - 1)));
    const shown = [];
    let size = 0;
    for (let number = first; number <= last; number++) {
      const row = `${number}\t${lines[number - 1]}`;
      if (shown.length && size + row.length + 1 > WINDOW_CHARS) break;
      shown.push(row.length > WINDOW_CHARS ? `${row.slice(0, WINDOW_CHARS)} [line cut]` : row);
      size += row.length + 1;
    }
    const end = first + shown.length - 1;
    const footer = end < total
      ? `[lines ${first}–${end} of ${total}; the next window starts at start_line ${end + 1}]`
      : `[lines ${first}–${end} of ${total}; end of output]`;
    return { ok: true, output: `${shown.join('\n')}\n${footer}`, meta: { lines: total, first, last: end } };
  },
};
