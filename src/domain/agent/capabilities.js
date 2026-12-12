import { AGENT_LOOP_CONTRACT as C } from '../../../shared/agent/loopContract.js';
import { parseMcpToolId } from '../../mcp/toolId.js';

export const CAPABILITY_LABELS = Object.freeze({readFiles:'读取文件',writeFiles:'修改文件',runCommands:'运行命令',network:'联网',knowledgeMemory:'知识与记忆',generateMedia:'生成媒体',delegate:'委派'});
const list = value => [...new Set(Array.isArray(value) ? value.filter(v=>typeof v==='string' && v.length<=200 && v.trim()).map(v=>v.trim()) : [])].sort();
export function normalizeCapabilities(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return {version:1,...Object.fromEntries(Object.keys(CAPABILITY_LABELS).map(key=>[key,value[key]===true])),mcpServers:list(value.mcpServers),skills:list(value.skills),connectors:list(value.connectors)};
}
export const emptyCapabilities = () => normalizeCapabilities({});
// Every Agent shares the full base set (user decision 2026-10-22: sub-agents were
// "useless" without web search and media); only the main Agent delegates by default.
// `equipment` is what the install already has on (skills, MCP servers,
// connectors): Agents start with all of it, and each whitelist can change later.
export function recommendedCapabilities(id,{skills=[],mcpServers=[],connectors=[]}={}) {
  return normalizeCapabilities({readFiles:true,writeFiles:true,runCommands:true,network:true,knowledgeMemory:true,generateMedia:true,delegate:id==='main',skills,mcpServers,connectors});
}
export function intersectCapabilities(a,b) {
  a=normalizeCapabilities(a);b=normalizeCapabilities(b);
  if (!a) return b;if (!b) return a;
  return normalizeCapabilities({...Object.fromEntries(Object.keys(CAPABILITY_LABELS).map(k=>[k,a[k]&&b[k]])),...Object.fromEntries(['mcpServers','skills','connectors'].map(k=>[k,a[k].filter(id=>b[k].includes(id))]))});
}
export function hasCapability(capabilities, key) { return !capabilities || capabilities[key]===true; }
// Internal routing jobs that may run on their own model connection (plan A
// phase A5-1, 2026-11-04): the value is an llm profile id; absent means the
// member follows the conversation's connection.
export const INTERNAL_JOB_ROLES=Object.freeze(['research','social','lookup','calculate','execute']);
function jobModels(value) {
  const out={};
  for (const role of INTERNAL_JOB_ROLES) { const id=value?.[role]; if (typeof id==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(id)) out[role]=id; }
  return Object.keys(out).length?out:undefined;
}
// A member's token cap and timeout are totals for its whole run, and a fixed
// part of each is held back for wrapping up (shared/agent/runBudget.js
// reserveDelivery / budgetExhausted: floor(T/16) + the delivery and check
// output for tokens, the delivery deadline for time). A saved value at or
// below that reserve left the member nothing to work with: it handed back
// without a single step, and the page accepted 1. A lower saved value is
// raised to the floor (settings audit 2026-11-10).
export const MEMBER_LIMIT_FLOORS=Object.freeze({maxTokens:20000,timeoutMs:120000});
// What a member can spend on the work itself out of a total cap.
export function memberWorkTokens(total) {
  const held=Math.min(C.delivery.inputTokens,Math.floor(total/4),Math.floor(total/16))+C.delivery.outputTokens+C.delivery.checkOutputTokens;
  return Math.max(0,total-held);
}
export const memberWorkMs=total=>Math.max(0,total-C.delivery.deadlineMs);
export function normalizeCollaboration(value={}) {
  const bounded=(v,f,max,min=1)=>Number.isInteger(v)&&v>=1?Math.max(min,Math.min(v,max)):f;
  const jobs=jobModels(value.jobModels);
  return {...(value.maxTaskIterations !== undefined ? {maxTaskIterations:bounded(value.maxTaskIterations,C.loop.maxIterations,C.guardLimits.maxRounds)} : {}),canDelegate:value.canDelegate===true,delegateTargets:list(value.delegateTargets),maxDelegationDepth:bounded(value.maxDelegationDepth,1,3),maxIterations:bounded(value.maxIterations,C.delegationLimits.iterations,20),maxTokens:bounded(value.maxTokens,32000,200000,MEMBER_LIMIT_FLOORS.maxTokens),timeoutMs:bounded(value.timeoutMs,180000,900000,MEMBER_LIMIT_FLOORS.timeoutMs),...(jobs?{jobModels:jobs}:{})};
}
export function intersectCollaboration(a,b) {
  a=normalizeCollaboration(a);b=normalizeCollaboration(b);
  // The default is chosen after merging. An absent setting imposes no
  // additional cap on the explicit global or project round count.
  return {...(a.maxTaskIterations !== undefined || b.maxTaskIterations !== undefined ? {maxTaskIterations:Math.min(a.maxTaskIterations ?? C.guardLimits.maxRounds,b.maxTaskIterations ?? C.guardLimits.maxRounds)} : {}),canDelegate:a.canDelegate&&b.canDelegate,delegateTargets:a.delegateTargets.filter(id=>b.delegateTargets.includes(id)),
    ...Object.fromEntries(['maxDelegationDepth','maxIterations','maxTokens','timeoutMs'].map(key=>[key,Math.min(a[key],b[key])])),
    ...((b.jobModels||a.jobModels)?{jobModels:b.jobModels||a.jobModels}:{})};
}
// Tool self-description (tools/tool.js `capability`). The domain cannot import
// the tool registry, so callers hand the tool object in; the resolved
// requirement grammar is: null (always allowed) | key | key[] (all) | {anyOf:[keys]}.
const CAPABILITY_KEYS=new Set(Object.keys(CAPABILITY_LABELS));
export function declaredCapabilityRequirement(tool, args) {
  if (!tool || typeof tool!=='object' || tool.capability===undefined) return undefined;
  return typeof tool.capability==='function' ? tool.capability(args) : tool.capability;
}
// Unknown shapes fail closed: a typo in a declaration never widens access.
export function capabilityRequirementAllowed(requirement, capabilities) {
  const c=normalizeCapabilities(capabilities);
  if (!c) return true;
  if (requirement===null) return true;
  if (typeof requirement==='string') return CAPABILITY_KEYS.has(requirement) && c[requirement]===true;
  if (Array.isArray(requirement)) return requirement.length>0 && requirement.every(key=>CAPABILITY_KEYS.has(key) && c[key]===true);
  if (requirement && typeof requirement==='object' && Array.isArray(requirement.anyOf)) return requirement.anyOf.some(key=>CAPABILITY_KEYS.has(key) && c[key]===true);
  return false;
}
// Legacy id tables: consulted only when the tool declares no `capability`.
const READ=new Set(['file_read','glob','grep','media_info']);
const WRITE=new Set(['file_write','file_edit','file_delete','file_move','file_mkdir','xlsx']);
const NETWORK=new Set(['web_search','fetch_url','web_screenshot','media_api','translate','browser_open','browser_snapshot','browser_click','browser_fill','browser_wait_for','browser_close']);
// Read-only view of the legacy tables for hosts that classify tools (internal
// routing jobs); the executor still decides with toolCapabilityAllowed.
export function legacyCapabilityRequirement(id) {
  if (READ.has(id)) return 'readFiles';
  if (WRITE.has(id)) return 'writeFiles';
  if (NETWORK.has(id)) return 'network';
  return null;
}
/**
 * @param {string} id
 * @param {Object|null} capabilities
 * @param {Object} [args] - undefined for visibility checks (any action)
 * @param {Object} [tool] - the tool object; its `capability` declaration wins over the id tables
 */
export function toolCapabilityAllowed(id, capabilities, args, tool) {
  const c=normalizeCapabilities(capabilities);
  if (!c) return true; // Existing profiles stay unchanged until the user accepts the migration preview.
  if (id.startsWith('mcp:')) {
    const parsed=parseMcpToolId(id);
    if(!parsed || !c.mcpServers.includes(parsed.server)) return false;
    const needsNetwork=(tool?.id===id && tool.capability==='network') ||
      ['melo-xiaohongshu','melo-douyin','melo-public-media'].includes(parsed.server);
    return !needsNetwork || c.network;
  }
  if (id.startsWith('skill:')) return c.skills.includes(id.slice(6));
  const declared=tool && tool.id===id ? declaredCapabilityRequirement(tool,args) : undefined;
  if (declared!==undefined) return capabilityRequirementAllowed(declared,c);
  if (READ.has(id)) return c.readFiles;
  if (WRITE.has(id)) return c.writeFiles;
  if (NETWORK.has(id)) return c.network;
  if (id==='bash'||id==='command_output') return c.runCommands;
  if (id==='agent'||id==='delegate') return c.delegate;
  if (id==='calculator') return true;
  if (id==='search_history'||id==='read_history'||id==='reminder') return c.knowledgeMemory;
  if (id==='knowledge') return c.knowledgeMemory && (!args||args.action!=='index'||c.readFiles);
  if (id==='clipboard') return args ? (args.action==='read'?c.readFiles:c.writeFiles) : c.readFiles||c.writeFiles;
  if (id==='pdf') {
    if (!args) return c.readFiles||c.writeFiles;
    const read=args.action==='read';
    const remote=Object.values(args).some(v=>typeof v==='string'&&/^https?:\/\//i.test(v));
    return (read?c.readFiles:c.writeFiles) && (!remote||c.network) && (read||['write','structured','from_spec'].includes(args.action)||c.readFiles);
  }
  if (id==='image') {
    if (!args) return c.readFiles||c.generateMedia;
    return ['info','ocr'].includes(args.action)?c.readFiles: c.generateMedia && (!args.output||c.writeFiles) && (args.action!=='process'||c.readFiles&&c.writeFiles);
  }
  return false; // New/plugin tool identifiers need an explicit mapping, never trust self-declared permissions.
}
export const filterToolsByCapabilities = (tools,capabilities) => tools.filter(t=>t.id!=='agent' && (t.id!=='delegate'||capabilities?.delegate===true) && toolCapabilityAllowed(t.id,capabilities,undefined,t));
export function migrateLegacyCapabilities(profile, {skills=[],connectors=[]}={}) {
  const tools=new Set(profile.tools || []), local=tools.has('local-files');
  return normalizeCapabilities({readFiles:local,writeFiles:local,runCommands:tools.has('local-command'),network:tools.has('search'),knowledgeMemory:tools.has('artifacts')||tools.has('search'),
    mcpServers:tools.has('external-connectors')?profile.enabledMcpServerIds:[],
    connectors:tools.has('external-connectors')?connectors.filter(c=>!Array.isArray(profile.enabledConnectorIds)||profile.enabledConnectorIds.includes(c.id)).map(c=>c.id):[],
    skills:tools.has('skills')?skills.filter(s=>(!Array.isArray(profile.enabledSkillIds)||profile.enabledSkillIds.includes(s.id))&&(!s.allowedAgentIds?.length||s.allowedAgentIds.includes(profile.id))).map(s=>s.id):[]});
}
