import { TURN_LIMITS, hasNewLimits, narrowTurnPolicy } from '../../shared/agent/turnAccess.js';
import { requestAllowsTool } from '../../shared/agent/retrieval/requestPolicy.js';

// A request context carries a read-only policy. The owner stays private to
// this execution (not a chat ID, which can be reused). A new supplement
// tightens existing readers, including nested agents already awaiting I/O.
const owners = new WeakMap();

export function createTurnAccess(initial = {}) {
  let limits = narrowTurnPolicy({},initial);
  let closed = false;
  const listeners = new Set();
  const media = new AbortController();

  function publish() {
    if (closed || !requestAllowsTool('remote_media',limits)) media.abort();
    for (const check of [...listeners]) check();
  }
  function restrict(source) {
    if (closed || !hasNewLimits(limits,source)) return;
    limits = narrowTurnPolicy(limits,source);
    publish();
  }
  function bind(base = {}) {
    if (owners.get(base) === owner) return base;
    restrict(base);
    const view = {...base};
    for (const key of TURN_LIMITS) {
      const original = view[key];
      Object.defineProperty(view,key,{enumerable:true,get() {
        if (closed && (key === 'toolsForbidden' || key === 'fetchForbidden' || key === 'searchForbidden')) return true;
        return limits[key] || original;
      }});
    }
    owners.set(view,owner);
    return Object.freeze(view);
  }
  function watch(check) {
    if (!closed) listeners.add(check);
    check();
    return () => listeners.delete(check);
  }
  function close() {
    if (closed) return;
    closed = true;
    publish();
    listeners.clear();
  }
  const owner = Object.freeze({
    restrict, bind, watch, close,
    // Reading a link ahead of the turn only saves time: the model can open it itself.
    stopReadingAhead: () => media.abort(),
    binding:Object.freeze({mediaSignal:media.signal}),
    get restrictions() { return limits; },
  });
  publish();
  return owner;
}

// A context spread must never turn inherited limits into a stale snapshot.
// Only the turn that issued the original policy can change its restrictions.
export function restrictTurn(inherited, policy) {
  const owner = owners.get(inherited);
  // Preserve the parsed instruction of the current goal. Only restrictions
  // cross from the parent. A closed parent cannot adopt a new owner.
  const next = narrowTurnPolicy(policy, inherited);
  return owner?.bind(next) ?? next;
}

// This also identifies an expired view without exposing its controller.
export function turnAccessBinding(policy) {
  return owners.get(policy)?.binding;
}

export function watchToolAuthority(policy, tool, args, revoke) {
  const owner = owners.get(policy);
  return owner?.watch(() => {
    if (!requestAllowsTool(tool,policy,args)) revoke();
  });
}
