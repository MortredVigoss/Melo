import { denialKey } from '../../shared/agent/retrieval/toolNeeds.js';
import { requestAllowsTool } from '../../shared/agent/retrieval/requestPolicy.js';

// A request may lose authority while prompt assembly, tracing or account
// refresh is awaiting I/O. This registry holds dependencies, never content.
// Once serialized, an opaque body must be discarded, not edited as prose.
export function createTurnMaterials(owner = {}) {
  const held = new Set();
  const receipts = new Set();
  const denied = () => Object.assign(new Error('本轮可用资料范围已变更，请按最新授权重新发起请求。'), { code:'MATERIAL_SCOPE_CHANGED' });
  const allowed = (policy, source) => !policy?.contextOnly && !policy?.localToolsForbidden &&
    !policy?.toolsForbidden && !policy?.[denialKey(source)];
  function allows(source, current = owner) {
    return allowed(owner,source) && allowed(current,source);
  }
  function retain(source, value) {
    if (!value || Array.isArray(value) && !value.length) return value;
    if (!allows(source)) throw denied();
    held.add(source);
    return value;
  }
  function check(current = owner) {
    for (const source of held) if (!allows(source,current)) throw denied();
    for (const tool of receipts) {
      if (!requestAllowsTool(tool,owner) || !requestAllowsTool(tool,current)) throw denied();
    }
  }
  return Object.freeze({
    allows, retain, check,
    observe(tool, args) {
      if (!tool) return;
      if (typeof tool === 'string') { receipts.add(tool); return; }
      // Capture only policy facts from the host declaration. Do not retain
      // arguments, results, run functions or a mutable registry entry.
      let capability = tool.capability;
      if (typeof capability === 'function') {
        try { capability = tool.capability(args); } catch { throw denied(); }
      }
      if (Array.isArray(capability)) capability = [...capability];
      else if (Array.isArray(capability?.anyOf)) capability = {anyOf:[...capability.anyOf]};
      receipts.add({id:tool.id, localOnly:tool.localOnly === true,
        searchDiscovery:tool.searchDiscovery === true, capability});
    },
    get protected() { return held.size + receipts.size > 0; },
  });
}
