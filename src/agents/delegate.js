import { requestAllowsTool } from '../../shared/agent/retrieval/requestPolicy.js';
import { toolEffect } from '../../shared/agent/toolEffects.js';
import { replyLocale } from '../../shared/agent/locale.js';
import { serverText } from '../shared/serverText.js';
import {resolveCapabilityContext} from '../services/agent/capabilityContext.js';
import {narrowCapabilityScope,missingCapabilityScope,scopeAllowsTool,visibleCapabilities} from '../domain/agent/capabilityScope.js';
import {randomUUID} from 'node:crypto';
import {runSubAgent} from './subAgent.js';
import { delegationTargetIds } from './delegationTargets.js';
import { toolCapabilityAllowed, normalizeCapabilities, intersectCapabilities, normalizeCollaboration } from '../domain/agent/capabilities.js';
import {getAllTools,getTool} from '../tools/registryCore.js';
import {currentRequestContext,runWithRequestContext} from '../runtime/requestScope.js';
import {summarizePricedUsage} from '../runtime/usage.js';
import {withWorkspaceWriter} from './workspaceScheduling.js';
import { createMemberHandoff } from './handoff.js';
import { taskAccessIds, attachTaskRefs, taskRefsOf, taskHandoff, taskResultsFor } from './taskResults.js';
import {narrowBudget,remainingMs} from '../runtime/runBudget.js';
import {setRunTimeout} from '../runtime/userWait.js';
import { endedBy } from '../runtime/limitDelivery.js';

// Keep configured equipment available. Only tools actually offered to this
// member can require a writer lease. A remote read-only hint is not authority.
function needsWriter(id) {
  if (id.startsWith('mcp:') || id.startsWith('skill:')) return true;
  const effect = toolEffect(id);
  return effect !== 'read' && effect !== 'compute';
}

const parallelReader=capabilities=>normalizeCapabilities({...normalizeCapabilities(capabilities),writeFiles:false,runCommands:false,generateMedia:false});

const HANDOVER_MS=3000;
export async function runConfiguredMember({concurrentReader=false,profile,parentCapabilities,allowedToolIds,config,task,instructions='',prior=[],background='',workspacePath,signal,sseEmitter,chatId,depth=1,agentProfiles,ancestry=[],maxDepth=1,extraTools=[],run=runSubAgent,chatSource,projectId}) {
 if(!normalizeCapabilities(profile.capabilities))return {ok:false,error:'AGENT_MIGRATION_REQUIRED',output:serverText('agentMigration', {name:profile.name||profile.id})};
 const parent=await resolveCapabilityContext(currentRequestContext());
 if(!parent)return missingCapabilityScope();
 // Rule 1 (capability elevation): the member's own settings are its ceiling;
 // its base is own ∩ the parent's grant-free scope. Grants are per Agent and
 // checked live by the executor, so a parent's grant is never inherited.
 const language=replyLocale({},task,{agentLanguage:profile.replyLanguage,interfaceLanguage:parent.replyLocale || config.replyLanguage || parent.interfaceLanguage});
 const parentScope=parent.capabilityScope;
 const parentBase=intersectCapabilities(parentScope.elevation?.base ?? parentScope.capabilities,parentCapabilities);
 // Members researching in parallel do not write that round: every Agent has
 // the full base set since 2026-10-22, and a member that may write holds the
 // workspace lease for its whole run, which would serialise them.
 const own=concurrentReader?parallelReader(profile.capabilities):profile.capabilities;
 const capabilityScope=narrowCapabilityScope(parentScope,{capabilities:intersectCapabilities(own,parentBase),allowedToolIds:taskAccessIds(allowedToolIds),agentId:profile.id,source:'member',
  member:{ceiling:own,parent:parentBase,parentAgentId:parentScope.agentId}});
 const capabilities=capabilityScope.capabilities;
 // What the member may see or ask for (its ceiling, with an interactive surface).
 const requestable=visibleCapabilities(capabilityScope);
 const settings=normalizeCollaboration(profile.collaboration);
 extraTools=extraTools.filter(t=>!t.allowedAgentIds?.length||t.allowedAgentIds.includes(profile.id));
 const toolObject=id=>extraTools.find(t=>t.id===id)||getTool(id)||undefined;
 // The narrowed scope includes any tighter whitelist inherited from the lead.
 const toolIds=(capabilityScope.allowedToolIds ?? [...getAllTools(),...extraTools].map(t=>t.id)).filter(id=>{
   const tool=toolObject(id);
   return toolCapabilityAllowed(id,requestable,undefined,tool) && requestAllowsTool(tool || id,parent.requestToolPolicy);
 });
 const controller=new AbortController();const abort=()=>controller.abort(signal?.reason);signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
 // Run budget (C1): the member gets a child pool — its own timeoutMs cut to
 // the parent's remaining time, token/tool limits = parent remaining — and
 // whatever it spends is charged to the parent as well.
 const budget=narrowBudget(parent.budget||null,{deadlineMs:settings.timeoutMs});
 const timeoutMs=Math.max(1,Math.min(settings.timeoutMs,remainingMs(budget)));
 const endTimer=setRunTimeout(budget,()=>controller.abort(Object.assign(new Error('Member time budget exhausted'),{name:'TimeoutError',code:'MEMBER_TIMEOUT'})),timeoutMs);
 const receipts=[], started=Date.now(), memberId=randomUUID();
 const emit=(type,event)=>sseEmitter?.(type,type==='execution_event'?{...event,id:`member:${memberId}:${event.id}`,actorName:profile.name}:{...event,agentId:profile.id});
 const invoke=async()=>{
  // Project after acquiring a writer lease, never before the wait. The new
  // member may have fewer permissions than the source of the work.
  const viewer=taskResultsFor({allowedToolIds:toolIds,signal:controller.signal});
  const receiver=prior.length && viewer && await viewer.refresh()?viewer:null;
  const forwarded=prior.map(h=>taskHandoff(h,receiver));
  const hints=prior.length?instructions+'\n'+JSON.stringify(forwarded):instructions;
  const taskParents=forwarded.flatMap(h=>h.results||[]);
  return run({extraTools,task,taskParents,instructions:hints,background,agentProfile:profile,config:{...config,replyLanguage:language,model:profile.model || config.model,modelResolvedForTurn:true},workspacePath,signal:controller.signal,sseEmitter:emit,chatId,depth,allowedToolIds:toolIds,capabilities,roleId:profile.id,agentProfiles,collaboration:settings,ancestry:[...ancestry,profile.id],maxDepth,maxIterations:settings.maxIterations,maxTokens:settings.maxTokens,chatSource,projectId,onProviderResponse:r=>{if(!controller.signal.aborted)receipts.push(r);}});
 };
 const scoped=()=>runWithRequestContext(Object.freeze({...parent,replyLocale:language,agentId:profile.id,memberBudgetOwner:profile.id,capabilityScope,...(budget?{budget}:{})}),invoke);
 // The list already accounts for capabilities available via approval. Keep
 // unknown actions exclusive, even if their provider says they are read-only.
 const writer=concurrentReader
   ? toolIds.some(needsWriter)
   : requestable.writeFiles||requestable.runCommands||requestable.generateMedia||requestable.mcpServers.length>0||requestable.connectors.length>0;
 emit('execution_event',{kind:'pipeline',id:'handoff',messageId: 'stage.member',module:'compute',status:'running',input:task});
 let outcome, stopWaiting;
 // Out of time is not cancelled: the member hands over what it has written or read. Only one that does not
 // react is given up. Whatever it had was lost here until 2026-12-26.
 const outOfTime=()=>endedBy(controller.signal)==='DEADLINE_EXCEEDED';
 let giveUp;
 const cancelled=new Promise((_,reject)=>{stopWaiting=()=>{const stop=()=>reject(controller.signal.reason || Object.assign(new Error('Member cancelled'),{code:'ABORTED'}));if(outOfTime())giveUp=setTimeout(stop,HANDOVER_MS);else stop();};controller.signal.addEventListener('abort',stopWaiting,{once:true});});
 try {
  if(controller.signal.aborted)throw controller.signal.reason || new Error('Member cancelled');
  // Keep a writer lease until its underlying work settles, even if the caller stops waiting.
  outcome=await Promise.race([writer?withWorkspaceWriter(workspacePath,controller.signal,scoped):scoped(),cancelled]);
 }
 catch(error){outcome={ok:false,output:error.message,meta:{aborted:controller.signal.aborted}};}
 finally {endTimer();signal?.removeEventListener('abort',abort);controller.signal.removeEventListener('abort',stopWaiting);clearTimeout(giveUp);}
 // Reaching the member's own time limit is not a cancellation: nobody stopped it. It was reported as
 // cancelled ("已取消") although "超出预算" exists for exactly this (2026-11-10 audit).
 const timedOut=controller.signal.aborted&&outOfTime();
 if(controller.signal.aborted&&!(timedOut&&outcome.ok)) outcome={...outcome,ok:false,meta:{...outcome.meta,aborted:!timedOut,...(timedOut?{budgetExceeded:true}:{})}};
 const usage=summarizePricedUsage(receipts,config.modelPricing || {}),handoff=attachTaskRefs(createMemberHandoff(task,outcome,usage),taskRefsOf(outcome));
 const result={...outcome,reported:outcome.ok===true,ok:outcome.ok&&handoff.status==='completed',role:profile.id,agentId:profile.id,name:profile.name,memberId,receipts,usage,handoff,cancelled:controller.signal.aborted&&!timedOut,durationMs:Date.now()-started};
 emit('execution_event',{kind:'pipeline',id:'handoff',messageId: 'stage.handoff',module:'compute',status:result.cancelled?'cancelled':result.ok?'completed':timedOut?'interrupted':'failed',output:JSON.stringify(handoff),handoff,agentId:profile.id,memberId,
  // Counted in the task space's token total like the member's tool calls (see internalMembers.js).
  ...(usage.requests-usage.unknown>0?{api:{usage:{input:usage.input,output:usage.output}}}:{})});
 return result;
}
export async function delegateTask(args,context={}) {
 const resolved=await resolveCapabilityContext(currentRequestContext() || context.requestContext);
 const settings=normalizeCollaboration(context.collaboration);
 const maxDepth=Math.min(context.maxDelegationDepth ?? settings.maxDelegationDepth,settings.maxDelegationDepth);
 const depth=context.agentDepth ?? 0;
 const agentId=context.agentId || resolved?.capabilityScope?.agentId;
 const ancestry=[...new Set([...(context.ancestry || []),agentId].filter(Boolean))];
 const targets=delegationTargetIds({collaboration:settings,agentId,agentProfiles:context.agentProfiles,ancestry,depth,maxDepth});
 if(!targets.includes(args?.agentId) || !scopeAllowsTool(narrowCapabilityScope(resolved?.capabilityScope,{capabilities:context.capabilities}),'delegate')) return {ok:false,error:'DELEGATION_DENIED',output:serverText('delegationDenied')};
 const target=context.agentProfiles[args.agentId];
 const result=await runConfiguredMember({extraTools:context.extraTools,profile:target,parentCapabilities:context.capabilities,allowedToolIds:context.allowedToolIds,config:context.config,task:args.task,instructions:args.instructions,background:context.memberBackground || '',workspacePath:context.workspacePath,signal:context.signal,sseEmitter:context.sseEmitter,chatId:context.chatId,depth:depth+1,maxDepth,agentProfiles:context.agentProfiles,ancestry,chatSource:context.chatSource,projectId:context.projectId});
 // Preflight failures have no member. Once it ran, even an error carries a
 // handoff, observations and usage needed by the lead and persisted history.
 if(!result.handoff)return result;
 const summary=taskHandoff(result.handoff,taskResultsFor());
 return {...result,output:JSON.stringify(summary),meta:{...result.meta,handoff:result.handoff,member:{agentId:result.agentId,name:result.name,memberId:result.memberId,durationMs:result.durationMs},receipts:result.receipts}};
}
export const delegateTool={id:'delegate',name:'Delegate',description:'Delegate a focused task to an authorized configured Agent. The member uses its own persona/model and the intersection of both capability sets. Returns a structured handoff.',category:'agent',examples:[{agentId:'custom-1',task:'Draft the reply in your own voice from these verified findings.'}],requiresPermission:false,isConcurrencySafe:false,timeout:920000,parametersSchema:{type:'object',properties:{agentId:{type:'string'},task:{type:'string'},instructions:{type:'string'}},required:['agentId','task']},run:delegateTask};
