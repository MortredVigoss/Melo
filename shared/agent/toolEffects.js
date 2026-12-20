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
  if (name === 'image') return ['ocr', 'info', 'analyze'].includes(args.action) ? 'read' : 'write';
  if (name === 'knowledge') return ['search', 'status'].includes(args.action) ? 'read' : 'write';
  // An MCP read-only annotation is useful for presentation, not authority.
  if (declaration.readOnly === true) return 'read';
  return 'unknown';
}

// A transport and its tool can each report an error. Keep interruption
// information even when the other layer reports a generic failure.
const INTERRUPTED = new Set(['TIMEOUT','TOOL_TIMEOUT','ABORTED','DEADLINE_EXCEEDED','BUDGET_EXHAUSTED','OPERATION_UNCERTAIN']);
const UNCONFIRMED = new Set(['ECONNRESET','ETIMEDOUT','EPIPE','UND_ERR_SOCKET',
  'CONNECTOR_OUTCOME_UNKNOWN','FILE_OUTCOME_UNKNOWN']);
export function interruptionCode(result) {
  if (!result || result.ok) return undefined;
  if (result.meta?.timedOut) return 'TIMEOUT';
  if (result.meta?.aborted) return 'ABORTED';
  const codes = [result.code, result.error, result.meta?.code];
  if (codes.some(code => UNCONFIRMED.has(code)) ||
      (result.meta?.executionStarted === true && result.meta?.denied === true)) return 'OPERATION_UNCERTAIN';
  return codes.find(code => INTERRUPTED.has(code));
}

// A local refusal is safe to forget only before the effect. A late denial,
// cancellation or broken reply cannot revoke a previously dispatched action.
export function operationOutcome(result) {
  if (result?.ok === true) return 'successful';
  const meta = result?.meta;
  if (meta?.executionStarted === false ||
      (meta?.executionStarted == null && meta?.denied === true)) return 'unstarted';
  return 'uncertain';
}

// Only a complete replacement identifies both the target and its new value.
// Appends, patches and arbitrary commands cannot establish that relationship.
export function replacementTarget(name, args) {
  return name === 'file_write' && typeof args?.path === 'string' && args.path &&
    typeof args.content === 'string' ? 'file:' + args.path : null;
}
