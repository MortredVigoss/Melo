import { organizerEffect } from './organizer.js';
// Completion/replay semantics only. These declarations NEVER grant permission.
// Unknown extensions remain conservative; concurrency is not a read-only claim.
const READ = new Set(['file_read', 'glob', 'grep', 'read_history', 'search_history', 'web_search', 'fetch_url', 'open_url', 'web_screenshot', 'media_info', 'browser_snapshot', 'browser_read', 'browser_screenshot', 'calendar_list_events', 'reminders_list', 'contacts_search', 'contacts_get', 'location_get', 'get_location', 'location_current']);
const COMPUTE = new Set(['calculator', 'translate']);
const WRITE = new Set(['file_write', 'file_edit', 'file_delete', 'file_move', 'file_mkdir', 'xlsx', 'calendar_create_event', 'reminders_create', 'reminders_complete', 'phone_use', 'phone_workflow', 'run_workflow']);

export function toolEffect(name, args = {}, declaration = {}) {
  // Reading, waiting, and passing the screen to the user or to the host's own checks change nothing by themselves.
  if (name === 'phone_action') return ['observe', 'list_apps', 'wait', 'collect', 'handoff', 'finish', 'checkpoint'].includes(args.action) || args.action === 'clipboard' && args.get === true ? 'read' : 'write';
  if (['read', 'compute', 'write'].includes(declaration.effect)) return declaration.effect;
  if (organizerEffect(name)) return organizerEffect(name);
  if (READ.has(name)) return 'read';
  if (COMPUTE.has(name)) return 'compute';
  if (WRITE.has(name)) return 'write';
  if (name === 'pdf') return args.action === 'read' ? 'read' : 'write';
  if (name === 'file_restore') return args.action === 'list' ? 'read' : 'write';
  if (name === 'image') return ['ocr', 'info', 'analyze', 'view'].includes(args.action) ? 'read' : 'write';
  if (name === 'knowledge') return ['search', 'status'].includes(args.action) ? 'read' : 'write';
  // An MCP read-only annotation is useful for presentation, not authority.
  if (declaration.readOnly === true && declaration.replaySafe !== false) return 'read';
  return 'unknown';
}

/**
 * The effect of this very call. A tool whose effect is unknown may say that a call only reads (`ls`, the list of
 * reminders, where this computer is) or checks a project. One rule for the ledger of repeats, the core and the
 * record of the turn. It is what the tool says of itself, so what may run unattended does not go by it.
 */
export function callEffect(name, args = {}, tool = {}) {
  const effect = toolEffect(name, args, tool);
  if (effect !== 'unknown' || typeof tool?.effectFor !== 'function') return effect;
  const refined = tool.effectFor(args);
  return ['read', 'compute'].includes(refined) ? refined : effect;
}

// A transport and its tool can each report an error. Keep interruption
// information even when the other layer reports a generic failure.
const INTERRUPTED = new Set(['TIMEOUT','TOOL_TIMEOUT','ABORTED','DEADLINE_EXCEEDED','BUDGET_EXHAUSTED','OPERATION_UNCERTAIN']);
export function interruptionCode(result) {
  if (!result || result.ok) return undefined;
  if (result.meta?.timedOut) return 'TIMEOUT';
  if (result.meta?.aborted) return 'ABORTED';
  return [result.code, result.error, result.meta?.code].find(code => INTERRUPTED.has(code));
}

// Only a complete replacement identifies both the target and its new value.
// Appends, patches and arbitrary commands cannot establish that relationship.
export function replacementTarget(name, args) {
  return name === 'file_write' && typeof args?.path === 'string' && args.path &&
    typeof args.content === 'string' ? 'file:' + args.path : null;
}
