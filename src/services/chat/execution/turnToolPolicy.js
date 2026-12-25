import { ownSearchRefused } from '../../search/engineRefusals.js';
import { hasNewLimits, narrowTurnPolicy } from '../../../../shared/agent/turnAccess.js';
import { amendmentLimits } from '../../../../shared/agent/interpretation/limits.js';
import { readFlag } from '../../../../shared/agent/interpretation/reading.js';
import { restrictTurn } from '../../../runtime/turnAccess.js';
import { currentRequestContext } from '../../../runtime/requestScope.js';
import { summarizeAgentPrompt, TOOLS_PROHIBITED_PROMPT } from '../systemPrompt.js';
import { getRequestNetworkPolicy, requestAllowsTool } from '../../../../shared/agent/retrieval/requestPolicy.js';
import { denialKey } from '../../../../shared/agent/retrieval/toolNeeds.js';
import { publicLookupRequest } from '../../../../shared/agent/retrieval/publicLookupIntent.js';
import { TASK_PROGRESS_DEFINITION, TASK_PROGRESS_NAME } from '../../../../shared/agent/taskEvaluation.js';
import { internalRouteCatalog, amendInternalCatalog, ADAPTIVE_ROUTING_INSTRUCTIONS, MAX_ASSIGNMENTS, ROUTE_NAME } from '../../../../shared/agent/internalRouting.js';
import { internalRoleSuggestions } from './internalRoles.js';
import { buildSearchRoutingPrompt } from '../../../retrieval/searchRouter.js';
import { buildToolsSystemPrompt } from '../../../tools/systemPrompt.js';
import { createFunctionCallingSession, toolProtocolFor } from '../../../tools/functionCalling.js';
import { createToolDeferral, LOAD_TOOLS_NAME } from './deferredTools.js';
import { RAISE_RISK_DEFINITION, RAISE_RISK_NAME } from '../../../../shared/agent/riskLevel.js';

// Local tools may be off while online work can still be shared out.
const routingClosed = policy => policy.toolsForbidden === true || policy[denialKey('delegate')] === true;

function present(sections, profile, policy, tools, session, guidance, routing) {
  const result = sections.filter(section =>
    !policy.toolsForbidden || !['tool-routing', 'connectors', 'coding'].includes(section.id)).map(section => {
    if (policy.toolsForbidden && section.id === 'agent') return { ...section, text: summarizeAgentPrompt(profile, { toolsProhibited:true }) };
    if (section.id !== 'tools') return section;
    if (policy.toolsForbidden) return { ...section, text: TOOLS_PROHIBITED_PROMPT };
    return { ...section, text: [guidance, buildToolsSystemPrompt(tools,
      { includeExamples:false, native:session.native, protocol:session.protocol })].filter(Boolean).join('\n\n') };
  });
  if (routing) result.push({ id:'adaptive-routing', text:ADAPTIVE_ROUTING_INSTRUCTIONS, required:true });
  return Object.freeze(result);
}

// Prepared inputs belong to the graph and may be replayed. Mutable state here
// belongs to one invocation only. A session rebuild never resets call IDs.
export function createTurnToolPolicy({ livePolicy = value => value, graphState, latestUserMessage, teamTask, teamPlan, context, task, delegatedModelConfig, vision, env, config, assignments, raisesRisk = false }) {
  const { searchPlan, promptSections, activeAgentProfile } = graphState;
  const ambient = currentRequestContext() || context;
  const prepared = context.requestToolPolicy || getRequestNetworkPolicy(latestUserMessage);
  let policy = narrowTurnPolicy(prepared, ambient.requestToolPolicy);
  let routeGoal = searchPlan.sharedPlan?.resolvedGoal || latestUserMessage;
  let research = !policy.searchForbidden && !!searchPlan.sharedPlan?.research;
  let guidance = buildSearchRoutingPrompt(searchPlan);
  const extras = [...(graphState.skillTools || []), ...(graphState.mcpTools || [])];
  const revoked = new Set();
  // Analysis can still read metadata and run local OCR. The executor
  // checks the action too, including a call omitted from the schema.
  const analysisOnly = task?.action === 'analyze' && task.undecided !== true;
  if (analysisOnly) policy = Object.freeze({...policy, imageAnalysisOnly:true});
  function applyRestrictions(tools, previous) {
    for (const tool of tools) if (!requestAllowsTool(tool, policy)) revoked.add(tool.id);
    if (!requestAllowsTool('native_web_search', policy)) revoked.add('native_web_search');
    // The planner already handled the original limits, e.g. reading a supplied
    // link without searching. Only retire a plan on a new, conflicting limit.
    const plan = searchPlan.sharedPlan;
    const conflict = plan?.tools?.some(id => revoked.has(id) || !requestAllowsTool(id, policy))
      || (searchPlan.nativeWebSearchEnabled && revoked.has('native_web_search'));
    const changed = hasNewLimits(previous,policy);
    if (conflict || (changed && plan?.route !== 'fetch-url' && plan?.route !== 'unavailable')) guidance = '';
  }
  applyRestrictions([...graphState.promptTools, ...extras], prepared);
  let tools = graphState.promptTools.filter(tool => !revoked.has(tool.id)).map(tool => {
    const schema = tool.parametersSchema;
    const action = schema?.properties?.action;
    if (!analysisOnly || tool.id !== 'image' || !Array.isArray(action?.enum)) return tool;
    const choices = action.enum.filter(value => ['ocr','info'].includes(value));
    return {...tool, description:'Read image information or text only.', parametersSchema:{...schema, properties:{...schema.properties,
      action:{...action,enum:choices,description:choices.join(' | ')}}}};
  });
  // The connection's own search stands in while the engines refuse this computer's (engineRefusals.js). That can
  // begin in the middle of a turn, so each round looks again.
  const standsIn = () => searchPlan.nativeWebSearchFallback === true && ownSearchRefused();
  const hosted = () => (searchPlan.nativeWebSearchEnabled === true || standsIn()) && !revoked.has('native_web_search');
  const memberHosted = hosted() && (standsIn() || !searchPlan.sharedPlan?.availableTools?.includes('web_search'));
  let catalog = teamTask || teamPlan || routingClosed(policy) ? null : internalRouteCatalog(routeGoal,
    [...tools.map(t => t.id), ...(memberHosted ? ['native_web_search'] : [])], internalRoleSuggestions(tools));
  if (catalog) {
    tools.push({ id: ROUTE_NAME, name: ROUTE_NAME, description: catalog.definition.description, parametersSchema: catalog.definition.parameters });
    tools.push({ id: TASK_PROGRESS_NAME, name: TASK_PROGRESS_NAME, description: TASK_PROGRESS_DEFINITION.description, parametersSchema: TASK_PROGRESS_DEFINITION.parameters });
  }
  // Beside real tools only: a turn without tools stays one request without tools. It stays
  // offered after it was used, so the tool list and the cached prefix do not change.
  const offersRisk = raisesRisk && tools.length > 0;
  if (offersRisk) tools.push({ id: RAISE_RISK_NAME, name: RAISE_RISK_NAME, effect: 'compute', requiresPermission: false, description: RAISE_RISK_DEFINITION.description, parametersSchema: RAISE_RISK_DEFINITION.parameters });

  const sessionConfig = { ...delegatedModelConfig, ...(vision || {}), toolCalling: env.MELO_FUNCTION_CALLING || config.toolCalling };
  const protocol = toolProtocolFor(sessionConfig);
  const callIdScope = { callIds: new Set() };
  const deferral = createToolDeferral(tools, { enabled: env.MELO_DEFERRED_TOOLS !== '0' && config.deferredTools !== false, native: protocol !== 'xml' });
  const declaredTools = Object.freeze(deferral ? [...tools, deferral.loaderTool] : [...tools]);
  const initial = new Set(graphState.visibleToolIds || []);
  if (offersRisk) initial.add(RAISE_RISK_NAME);
  if (deferral) {
    initial.add(LOAD_TOOLS_NAME);
    tools = [...deferral.active, deferral.loaderTool];
  }
  const initialToolIds = Object.freeze([...initial].filter(id => !revoked.has(id) && requestAllowsTool(id, policy)));
  let cached;
  let loaded = false;
  function closeRouting() {
    if (!catalog) return;
    catalog = null;
    revoked.add(ROUTE_NAME);
    cached = null;
  }

  function amend(supplements) {
    for (const entry of supplements) {
      const amendment = getRequestNetworkPolicy(entry.text);
      const previous = policy;
      policy = narrowTurnPolicy(policy, amendment, amendmentLimits(entry.reading));
      applyRestrictions(declaredTools, previous);
      if (amendment.localSearch) guidance = '';
      // Revoking an app route need not waive research over a permitted route.
      research = !policy.searchForbidden && (research || (readFlag(entry.reading, 'routing', 'needsCurrentData') ?? publicLookupRequest(entry.text)));
      catalog = amendInternalCatalog(catalog, entry.text, revoked);
    }
    const loader = deferral?.restrict(revoked);
    if (deferral && !loader) revoked.add(LOAD_TOOLS_NAME);
    if (!catalog) revoked.add(ROUTE_NAME);
    routeGoal = [routeGoal, ...supplements.map(entry => entry.text)].join('\n');
    tools = tools.filter(t => !revoked.has(t.id)).map(t => {
      if (t.id === LOAD_TOOLS_NAME && loader) return loader;
      if (t.id !== ROUTE_NAME) return t;
      return { ...t, description:catalog.definition.description, parametersSchema:catalog.definition.parameters };
    });
    cached = null;
  }

  function round() {
    if (assignments.length >= MAX_ASSIGNMENTS) closeRouting();
    const live = livePolicy(policy);
    const current = hasNewLimits(live,policy) ? restrictTurn(live,policy) : live;
    // A queued amendment may not fit the resolved review goal. Its
    // restrictions still apply even when the text stays with the user.
    if (hasNewLimits(policy,current)) {
      const previous = policy;
      policy = narrowTurnPolicy(policy, current);
      applyRestrictions(declaredTools, previous);
      if (policy.searchForbidden) research = false;
      if (routingClosed(policy)) closeRouting();
      cached = null;
    }
    const leadNativeSearch = hosted();
    if (cached && cached.leadNativeSearch === leadNativeSearch) return cached;
    const excluded = new Set(revoked);
    const visible = new Set(initialToolIds.filter(id => !excluded.has(id)));
    const offered = tools.filter(t => !excluded.has(t.id));
    const roundSession = createFunctionCallingSession(sessionConfig, offered, callIdScope);
    const sections = present(promptSections, activeAgentProfile, policy, offered, roundSession, guidance, !!catalog);
    cached = Object.freeze({
      roundSession, sections, catalog, routeGoal, policy: current, research,
      leadNativeSearch,
      ledgerOffered: offered.some(t => t.id === TASK_PROGRESS_NAME),
      dispatchContext: Object.freeze({ ...ambient, requestToolPolicy: current }),
      extraTools: Object.freeze(extras.filter(t => !excluded.has(t.id) && requestAllowsTool(t, policy))),
      allowedToolIdList: Object.freeze([...visible]), excludedTools: Object.freeze([...excluded]),
      isVisible: id => visible.has(id), isRestricted: id => excluded.has(id),
    });
    return cached;
  }

  return Object.freeze({
    declaredTools, initialToolIds, protocol, allowNativeImage: task?.action !== 'analyze' || task.undecided === true,
    round, amend, closeRouting, isPending: name => !!deferral?.isPending(name),
    load: deferral ? tc => {
      const outcome = deferral.load(tc.arguments?.names);
      if (outcome.loaded.length) { tools = [...tools, ...outcome.loaded]; loaded = true; }
      return outcome;
    } : null,
    // Definitions loaded together are offered from the following request on.
    finishBatch() { if (loaded) { loaded = false; cached = null; } },
  });
}
