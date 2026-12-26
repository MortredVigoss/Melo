// Deferred tool definitions for the lead (2026-11-10 latency audit L4).
//
// The lead used to send every tool definition with every request: 82 tools and
// about 46 000 input tokens on the measured desktop setup, two thirds of them
// the schemas of MCP servers (27 chart tools, 22 browser tools) that most
// turns never touch. Here the lead keeps the built-in tools, the first skills and
// the router in full; MCP tools and further skills (`deferrable`) are listed by name with one line each inside a
// single `load_tools` tool, and the lead asks for a definition before it uses
// one. Loading runs nothing. Only the definitions are reclaimable when short
// on space; a released tool remains discoverable. Capability scope, approvals and the visible-tool
// list are unchanged, so a loaded tool is dispatched exactly as before.
//
// Members are not affected: a member only ever receives its own few tools.
import { compileFunctionTool } from '../../../tools/functionSchema.js';

export const LOAD_TOOLS_NAME = 'load_tools';
// Deferring is only worth a possible extra round when the definitions are large.
export const DEFERRED_MIN_TOOLS = 6;
export const DEFERRED_MIN_CHARS = 16000;
const MAX_NAMES = 24;

function oneLine(text) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  const sentence = flat.match(/^.*?[.。!?！？](?=\s|$)/u)?.[0] || flat;
  return sentence.length > 110 ? sentence.slice(0, 107).trimEnd() + '…' : sentence;
}

/**
 * Split a lead tool list into the tools whose definitions go out with every
 * request and the ones that are loaded on demand. Returns null when
 * deferring does not apply (text tool protocol, switched off, or too little
 * to save), in which case the caller keeps its list unchanged.
 */
export function createToolDeferral(tools = [], { enabled = true, native = true } = {}) {
  if (!enabled || !native) return null;
  const entries = [];
  for (const tool of tools) {
    if (typeof tool?.id !== 'string' || !tool.id.startsWith('mcp:') && tool.deferrable !== true) continue;
    let compiled;
    try { compiled = compileFunctionTool(tool); } catch { continue; }
    if (compiled.schemaError) continue;
    entries.push({ tool, name: compiled.definition.name, chars: JSON.stringify(compiled.definition).length });
  }
  const savedChars = entries.reduce((sum, entry) => sum + entry.chars, 0);
  if (entries.length < DEFERRED_MIN_TOOLS || savedChars < DEFERRED_MIN_CHARS) return null;
  const deferredIds = new Set(entries.map(entry => entry.tool.id));
  const byName = new Map();
  for (const entry of entries) { byName.set(entry.name, entry.tool); byName.set(entry.tool.id, entry.tool); }
  const pending = new Set(deferredIds);
  // Recency chooses what to release, never the order of the prompt prefix.
  const loadedIds = new Set();
  const restrictedIds = new Set();
  const recent = new Set();
  const touch = name => {
    const id = byName.get(name)?.id;
    if (id && !pending.has(id) && !restrictedIds.has(id)) {
      recent.delete(id);
      recent.add(id);
    }
  };
  // Keep the catalog stable across loads. A user amendment may only narrow it.
  const makeLoader = available => available.length ? Object.freeze({ id: LOAD_TOOLS_NAME, name: LOAD_TOOLS_NAME, effect: 'compute', requiresPermission: false,
    description: 'The following tools have definitions you can load on demand. If a needed definition is missing, call load_tools with its exact name. '
      + 'A tight context may release older definitions. Request only what you need next. If a single definition still cannot fit, report the limit instead of loading it repeatedly. '
      + 'Loading runs nothing and needs no approval. Only call a loaded tool if the current task still needs it. Permissions and approval still apply. Report actual failures accurately.\n'
      + available.map(entry => `- ${entry.name}: ${oneLine(entry.tool.description)}`).join('\n'),
    parametersSchema: { type: 'object', additionalProperties: false, required: ['names'],
      properties: { names: { type: 'array', minItems: 1, maxItems: MAX_NAMES, items: { type: 'string' }, description: 'Exact tool names from the list.' } } } }) : null;
  let loaderTool = makeLoader(entries);
  return {
    get loaderTool() { return loaderTool; },
    /** Rebuild only after revocation, including for definitions already loaded. */
    restrict(ids) {
      const previous = restrictedIds.size;
      for (const id of deferredIds) {
        if (!ids.has(id)) continue;
        restrictedIds.add(id);
        pending.delete(id);
        loadedIds.delete(id);
        recent.delete(id);
      }
      if (previous !== restrictedIds.size) loaderTool = makeLoader(entries.filter(entry => !restrictedIds.has(entry.tool.id)));
      return loaderTool;
    },
    savedChars,
    /** Tools that keep their full definition in every request, in their original order. */
    active: tools.filter(tool => !deferredIds.has(tool?.id)),
    /** Every deferred tool, loaded or not, for declarations that must cover the whole turn. */
    deferred: entries.map(entry => entry.tool),
    touch,
    // Keep full definitions when finishing the set costs no more than carrying
    // the loader. Caller confirms the exact wire cost for its own protocol.
    completeIfCheaper(cost) {
      if (!recent.size || !loaderTool || !pending.size) return;
      const rest = entries.filter(entry => pending.has(entry.tool.id)).map(entry => entry.tool);
      if (cost(rest) > cost([loaderTool])) return;
      const requested = [...recent];
      recent.clear();
      for (const tool of rest) { pending.delete(tool.id); loadedIds.add(tool.id); recent.add(tool.id); }
      requested.forEach(id => recent.add(id));
    },
    offered() {
      const active = [...loadedIds].map(id => byName.get(id));
      return pending.size && loaderTool ? [loaderTool, ...active] : active;
    },
    releaseOldest({keepLast = false} = {}) {
      if (recent.size <= Number(keepLast)) return false;
      const id = recent.values().next().value;
      recent.delete(id);
      loadedIds.delete(id);
      pending.add(id);
      return true;
    },
    /** True while `name` (wire name or id) is a listed tool whose definition is not loaded yet. */
    isPending(name) { const tool = byName.get(name); return !!tool && pending.has(tool.id); },
    /** Move the named tools into the loaded set; the report is the tool result the model reads. */
    load(names) {
      const requested = [...new Set((Array.isArray(names) ? names : []).filter(name => typeof name === 'string').map(name => name.trim()).filter(Boolean))].slice(0, MAX_NAMES);
      const loaded = [], already = [], unknown = [], restricted = [];
      for (const name of requested) {
        const tool = byName.get(name);
        if (!tool) unknown.push(name.slice(0, 120));
        else if (restrictedIds.has(tool.id)) restricted.push(name);
        else {
          if (pending.delete(tool.id)) { loadedIds.add(tool.id); loaded.push(tool); }
          else already.push(name);
          touch(name);
        }
      }
      const named = list => list.map(tool => entries.find(entry => entry.tool.id === tool.id).name);
      const report = { loaded: named(loaded), ...(already.length ? { alreadyLoaded: already } : {}), ...(unknown.length ? { unknown, hint: 'Use the exact names from the load_tools list.' } : {}),
        ...(restricted.length ? { restricted } : {}),
        next: loaded.length || already.length ? 'Loaded tools are now callable if still needed and permitted.' : 'Nothing was loaded.' };
      return { loaded, ok: loaded.length + already.length > 0, report: JSON.stringify(report) };
    },
  };
}
