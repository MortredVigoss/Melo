import { randomUUID } from 'node:crypto';
import { pendingTurnReading, turnNeedsMessage } from './turnAccess.js';
import { currentRequestContext } from './requestScope.js';
import { toolForDefinition } from '../tools/toolProtocol.js';
import { traceProviderPayload, traceEvent } from './loopTrace.js';
import { hostedToolAllowed, requestAllowsTool } from '../../shared/agent/retrieval/requestPolicy.js';

const HOSTED = new Set(['web_search', 'web_search_preview']);
// A turn owns an account identity, not an access token. Different
// provider calls can refresh a token but cannot silently switch users.
const accounts=new WeakMap();
export function bindProviderOwner(accountId,load) {
  const context=currentRequestContext();
  const owner=context?.turnEffects ?? context?.budget ?? context;
  const pinned=owner && accounts.get(owner);
  const expected=context?.config?.codexAuth?.accountId;
  const changed=()=>Object.assign(new Error('连接账号已经改变，请确认后重新发送。'),{code:'PROVIDER_ACCOUNT_CHANGED'});
  if (!accountId || (pinned && pinned!==accountId) || (expected && expected!==accountId)) throw changed();
  if (owner) accounts.set(owner,accountId);
  return async()=>{
    const next=await load();
    if (!next?.loggedIn || next.accountId!==accountId) throw changed();
  };
}

function requireCapability() {
  const current=currentRequestContext()?.capabilityCurrent;
  if (current && !current()) throw Object.assign(new Error('Tool authorization expired.'),{code:'REQUEST_TOOL_DENIED'});
}

function toolId(spec) {
  if (spec.type === 'web_search' || spec.type === 'web_search_preview') return 'native_web_search';
  return spec.function?.name || spec.name || spec.type;
}

// The model request is still a valid text/vision request when hosted
// operations are withdrawn. Never mutate the provider's cached catalog,
// the user's text or the transcript of earlier calls.
export function scopeProviderPayload(payload, policy) {
  if (!policy || !Array.isArray(payload.tools)) return payload;
  const tools = payload.tools.filter(spec => {
    const tool = toolForDefinition(spec);
    return !tool && HOSTED.has(spec.type) ? hostedToolAllowed(toolId(spec),policy) : requestAllowsTool(tool ?? toolId(spec),policy);
  });
  if (tools.length === payload.tools.length) return payload;
  const next = {...payload, tools};
  if (!tools.length) {
    delete next.tools;
    delete next.tool_choice;
    delete next.parallel_tool_calls;
  } else if (next.tool_choice && !['none','auto'].includes(next.tool_choice)) {
    // A forced, now-revoked choice must not force another operation.
    const id = toolId(next.tool_choice);
    if (!id || !tools.some(spec => toolId(spec) === id)) delete next.tool_choice;
  }
  if (!tools.some(spec => toolId(spec) === 'native_web_search') && Array.isArray(next.include)) {
    next.include = next.include.filter(field => !field.startsWith('web_search_call.'));
    if (!next.include.length) delete next.include;
  }
  return next;
}

// The trace writer can yield. Reproject until the serialized body still
// matches the live grant. Each iteration must remove at least one tool.
// There is no await between the final check and the transport invocation.
export async function sendModelRequest(fetchImpl, endpoint, init, payload, attempt = {}, transport, checkOwner) {
  const {requestToolPolicy:policy,turnMaterials:materials} = currentRequestContext() || {};
  let request = scopeProviderPayload(payload,policy);
  for (;;) {
    // A prepared body can contain an earlier receipt even with no tools
    // in this round. Never record or send it under a superseded scope.
    if (materials?.protected) {
      for (let pending; (pending = pendingTurnReading(policy, init.signal));) await pending;
      materials.check(policy);
    }
    const body = await traceProviderPayload(request);
    // A reading itself has no tools and must never have to wait for itself.
    if (request.tools?.length || materials?.protected) {
      for (let pending; (pending = pendingTurnReading(policy, init.signal));) await pending;
    }
    if (checkOwner) {
      await checkOwner();
      // An amendment can arrive during credential refresh. Project again
      // after it settles, and refresh the owner on the next iteration.
      if (request.tools?.length || materials?.protected) {
        const pending=pendingTurnReading(policy,init.signal);
        if (pending) { await pending; continue; }
      }
    }
    init.signal?.throwIfAborted();
    requireCapability();
    materials?.check(policy);
    const current = scopeProviderPayload(request, turnNeedsMessage(policy) ? { ...policy, networkUnconfirmed: true } : policy);
    if (current === request) {
      // Only the final, authorized body owns an attempt. Reprojection and
      // local refusal have not dispatched anything. Never put IDs on the wire.
      if (attempt.id) throw new Error('Model attempt already dispatched');
      attempt.id = randomUUID();
      attempt.transport = transport;
      traceEvent('model.transport.started', {source:'provider-wire', attemptId:attempt.id});
      return fetchImpl(endpoint,{...init,body});
    }
    traceEvent('model.provider.superseded', {source:'provider-wire'});
    request = current;
  }
}

// Standalone image calls have no safe text-only equivalent. Check at
// each provider operation, including a size fallback or subsequent download.
export const pendingImageReading = signal => pendingTurnReading(currentRequestContext()?.requestToolPolicy, signal);
export function requireImageAccess() {
  requireCapability();
  const policy = currentRequestContext()?.requestToolPolicy;
  if (turnNeedsMessage(policy) || !requestAllowsTool('image_generation',policy)) {
    throw Object.assign(new Error('Image request no longer authorized.'), {code:'REQUEST_TOOL_DENIED'});
  }
}
