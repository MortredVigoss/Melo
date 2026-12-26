// A conversation reference never falls back to a filesystem path. A path may
// name an older conversation picture too, but can always reach the file gate.
export function imageCapability(args) {
  if (!args) return { anyOf: ['readFiles', 'generateMedia'] };
  if (args.action === 'view' && !args.path) return null;
  if (['info', 'ocr', 'view'].includes(args.action)) return 'readFiles';
  const needs = ['generateMedia'];
  if (args.action === 'process' || (args.action === 'edit' && args.path)) needs.push('readFiles');
  if (args.action === 'process' || args.output) needs.push('writeFiles');
  return needs;
}

// What a tool ID consumes and changes, for limits the user states about a kind
// of work instead of a tool. A live tool's own `capability` declaration wins.
// Phones and saved plans pass bare IDs, which are listed here.
const CAPABILITY = Object.freeze({
  file_read: 'readFiles', glob: 'readFiles', grep: 'readFiles', media_info: 'readFiles',
  file_write: 'writeFiles', file_edit: 'writeFiles', file_delete: 'writeFiles', file_move: 'writeFiles', file_mkdir: 'writeFiles', file_restore: 'writeFiles', xlsx: 'writeFiles',
  bash: 'runCommands', command_output: 'runCommands',
  read_history: 'knowledgeMemory', search_history: 'knowledgeMemory', memory: 'knowledgeMemory',
  knowledge: args => args?.action === 'index' ? ['knowledgeMemory', 'readFiles'] : 'knowledgeMemory',
  image: imageCapability, image_generation: 'generateMedia', agent: 'delegate', delegate: 'delegate', route_task: 'delegate',
});
// Effects of the tools whose capability says less, or more, than what they do.
const EFFECTS = Object.freeze({
  file_write: ['write'], file_mkdir: ['write'], xlsx: ['write'], file_edit: ['edit'], file_delete: ['delete'], file_move: ['move'],
  file_restore: args => args.action === 'list' ? [] : ['write', 'edit'],
  pdf: args => args.action === 'read' ? [] : ['write'],
  image: args => ['ocr', 'info', 'view'].includes(args.action) ? [] : ['generate_media'],
  calendar_create_event: ['write'], reminders_create: ['write'], todo_create: ['write'],
  reminder: args => args.action === 'list' ? [] : [args.action === 'cancel' ? 'delete' : 'write'],
  phone_use: ['operate_device'], phone_action: ['operate_device'], phone_workflow: ['operate_device'], run_workflow: ['operate_device'],
});
const FILE_CHANGES = ['write', 'edit', 'delete', 'move'];
// What a tool that declares only a capability may do with it.
const IMPLIED = Object.freeze({ writeFiles: FILE_CHANGES, generateMedia: ['generate_media'] });

/** Limit key of one capability or effect in a turn policy. */
export const denialKey = name => 'deny_' + name;

function requirement(tool, id, args) {
  if (tool?.capability === undefined) return typeof CAPABILITY[id] === 'function' ? CAPABILITY[id](args) : CAPABILITY[id] ?? null;
  if (typeof tool.capability !== 'function') return tool.capability;
  // A catalog has no arguments yet. The same check runs again at dispatch.
  if (args === undefined) return null;
  try { return tool.capability(args); } catch { return undefined; }
}

/** Whether the words of the user forbid what this tool, or this call of it, does. */
export function deniedByLimits(tool, id, policy, args) {
  const denied = name => policy[denialKey(name)] === true;
  const known = Object.hasOwn(EFFECTS, id);
  const effects = typeof EFFECTS[id] !== 'function' ? EFFECTS[id] : args === undefined ? [] : EFFECTS[id](args ?? {});
  if (known && effects.some(denied)) return true;
  const denies = name => denied(name) || !known && Boolean(IMPLIED[name]?.some(denied));
  // A command can read and change files as well. Under such a limit only a
  // command that is known not to do that may run.
  if (id === 'bash') {
    if (denied('runCommands')) return true;
    if (args === undefined) return false;
    const kind = tool?.effectFor?.(args);
    return denied('readFiles') ? kind !== 'compute' : ['writeFiles', ...FILE_CHANGES].some(denied) && !['read', 'compute'].includes(kind);
  }
  const needed = requirement(tool, id, args);
  if (needed === undefined) return Object.keys(policy).some(key => key.startsWith(denialKey('')) && policy[key] === true);
  if (Array.isArray(needed?.anyOf)) return needed.anyOf.length > 0 && needed.anyOf.every(denies);
  return [needed].flat().some(name => typeof name === 'string' && denies(name));
}
