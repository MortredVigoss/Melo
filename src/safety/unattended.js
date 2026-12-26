import { realpath } from 'node:fs/promises';
import { sep } from 'node:path';
import { toolEffect } from '../../shared/agent/toolEffects.js';
import { redactSecretsInText } from '../tools/secretRedaction.js';
import { commandInputs } from './commandInputs.js';

// What a run may do while nobody is there. The rule names what is allowed and
// everything else waits for the user: deleting, sending, paying, controlling a
// device, and any tool this file does not know. Permissions the user saved for
// conversations they take part in do not count here; a saved refusal still does.
//
//   refuse()   the tool executor, before every call, members and skills included
//   permits()  the file gate, which knows the real path or the exact command
const WRITES = new Set(['file_write', 'file_edit', 'file_mkdir']);
const WRITE_KINDS = new Set(['write_new', 'write_overwrite', 'edit']);
const MAX_WAITING = 20, MAX_TARGET = 300;

export const UNATTENDED_INSTRUCTION = 'This message is the saved instruction of a task the user handed over, sent by its schedule. Carry it out once, now. When it runs is already arranged. '
  + 'Nobody is present during this run, so no approval can be given. A question (ask_user) ends the run; the user answers it later in this conversation. '
  + 'You may read, change files in this conversation\'s own folder, and run the commands the user approved for this task. '
  + 'When a step has to wait for the user, do not look for another way to do it. Finish with what was done and what waits for the user.';

// Each call made by a member or a skill passes the executor by itself.
const runsOwnTools = tool => tool.category === 'agent' || tool.id.startsWith('skill:');
// What an external tool server says about its own tools, read-only marks included, is only a claim.
const external = tool => tool.id.startsWith('mcp:');

function reads(tool, args) {
  const effect = toolEffect(tool.id, args, tool);
  return effect === 'read' || effect === 'compute';
}

function target(args = {}) {
  const value = args.command ?? args.path ?? args.paths ?? args.src ?? args.url ?? args.action ?? '';
  return redactSecretsInText(Array.isArray(value) ? value.join(', ') : String(value)).slice(0, MAX_TARGET);
}

/**
 * `root`     the task's own folder
 * `commands` `[{ command, inputs }]` the user approved for this task
 */
export function createUnattendedAuthority({ root, commands = [] }) {
  const waiting = [];
  // Commands that would run as they are once the user approves them for this task.
  const approvable = new Set();
  function wait(operation, what) {
    // A command the system sandbox stopped is not listed again as one that only lacks an approval.
    const listed = row => row.target === what && (row.operation === operation || (operation === 'bash' && row.operation === 'bash_outside_sandbox'));
    if (waiting.length < MAX_WAITING && !waiting.some(listed)) {
      waiting.push({ operation, target: what, ...(operation === 'bash' && approvable.has(what) ? { exact: true } : {}) });
    }
    return `"${operation}" has to wait for the user, who is not present. It was not carried out. Do not try another way.`;
  }
  return Object.freeze({
    /** What the run wanted to do and did not. `exact` marks a command whose whole text is shown. */
    waiting: () => waiting.map(row => ({ ...row })),
    wait,
    refuse(tool, args) {
      // Not a step of the work, so the task does not have to wait for it.
      if (tool.needsUser) return { ok: false, error: 'PERMISSION_NO_SURFACE', output: `"${tool.id}" is only available while the user is present. Nothing was changed. Continue with the work itself.`, meta: { denied: true, executionStarted: false } };
      if (!external(tool) && (reads(tool, args) || runsOwnTools(tool))) return null;
      // Once something waits, the run only reads: nothing may be built on a step that did not happen.
      if (!waiting.length && (WRITES.has(tool.id) || tool.id === 'bash')) return null;
      return { ok: false, error: 'PERMISSION_NO_SURFACE', output: wait(tool.id, target(args)), meta: { denied: true, executionStarted: false } };
    },
    async permits(kind, payload) {
      const own = await realpath(root).catch(() => null);
      if (!own) return false;
      if (WRITE_KINDS.has(kind)) return payload.withinWorkspace === true && !payload.hasSymlinkInChain && String(payload.realPath).startsWith(own + sep);
      if (kind !== 'bash' || payload.realCwd !== own) return false;
      approvable.add(payload.command);
      const approved = commands.find(row => row.command === payload.command);
      return Boolean(approved) && JSON.stringify(approved.inputs) === JSON.stringify(await commandInputs(payload.command, own));
    },
  });
}
