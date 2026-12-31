import { requestSearches } from '../../search/requestSearches.js';
import { hasNewLimits, narrowTurnPolicy } from '../../../../shared/agent/turnAccess.js';
import { amendmentLimits } from '../../../../shared/agent/interpretation/limits.js';
import { readFlag } from '../../../../shared/agent/interpretation/reading.js';
import { restrictTurn } from '../../../runtime/turnAccess.js';
import { currentRequestContext } from '../../../runtime/requestScope.js';
import { summarizeAgentPrompt, TOOLS_PROHIBITED_PROMPT, ASKING_STAYS_PROMPT } from '../systemPrompt.js';
import { requestAllowsTool } from '../../../../shared/agent/retrieval/requestPolicy.js';
import { denialKey } from '../../../../shared/agent/retrieval/toolNeeds.js';
import { TASK_PROGRESS_DEFINITION, TASK_PROGRESS_NAME, TASK_PROGRESS_START } from '../../../../shared/agent/taskEvaluation.js';
import { ASK_USER_DEFINITION, ASK_USER_NAME, mayAsk } from '../../../../shared/agent/askUser.js';
import { internalRouteCatalog, amendInternalCatalog, ADAPTIVE_ROUTING_INSTRUCTIONS, MAX_ASSIGNMENTS, ROUTE_NAME } from '../../../../shared/agent/internalRouting.js';
import { internalRoleSuggestions } from './internalRoles.js';
import { buildSearchRoutingPrompt } from '../../../retrieval/sharedSearchPlan.js';
import { buildToolsSystemPrompt } from '../../../tools/systemPrompt.js';
import { createFunctionCallingSession, toolProtocolFor } from '../../../tools/functionCalling.js';
import { createToolDeferral, LOAD_TOOLS_NAME } from './deferredTools.js';
import { fitRequestContext, requiredPromptTokens } from '../contextBudget.js';

// Local tools may be off while online work can still be shared out.
const routingClosed = policy => policy.toolsForbidden === true || policy[denialKey('delegate')] === true;

function present(sections, profile, policy, tools, session, guidance, routing, inputLimit) {
  const result = sections.filter(section =>
    !policy.toolsForbidden || !['tool-routing', 'connectors', 'coding'].includes(section.id)).map(section => {
    if (policy.toolsForbidden && section.id === 'agent') return { ...section, text: summarizeAgentPrompt(profile, { toolsProhibited:true }) };
    if (section.id !== 'tools') return section;
    // What is left then is the question to the user. Without native calls its form has to be in the prompt.
    if (policy.toolsForbidden) return { ...section, text: [TOOLS_PROHIBITED_PROMPT, tools.length ? ASKING_STAYS_PROMPT : '',
      tools.length && !session.native ? buildToolsSystemPrompt(tools, { includeExamples:false, protocol:session.protocol }) : ''].filter(Boolean).join('\n\n') };
    const options = { includeExamples:false, native:session.native, protocol:session.protocol };
    let text = buildToolsSystemPrompt(tools, options);
    if (!session.native && inputLimit && requiredPromptTokens({sections:[{text,required:true}]}) > inputLimit / 2)
      text = buildToolsSystemPrompt(tools, {...options, conciseParameters:true});
    return { ...section, text: [guidance, text].filter(Boolean).join('\n\n') };
  });
  if (routing) result.push({ id:'adaptive-routing', text:ADAPTIVE_ROUTING_INSTRUCTIONS, required:true });
  return Object.freeze(result);
}

// Prepared inputs belong to the graph and may be replayed. Mutable state here
// belongs to one invocation only. A session rebuild never resets call IDs.
export function createTurnToolPolicy({ livePolicy = value => value, graphState, latestUserMessage, teamTask, teamPlan, context, task, taskResultTool, delegatedModelConfig, vision, env, config, assignments, messages = [], inputTokens }) {
  const { searchPlan, promptSections, activeAgentProfile } = graphState;
  const ambient = currentRequestContext() || context;
  const prepared = context.requestToolPolicy || {};
  let policy = narrowTurnPolicy(prepared, ambient.requestToolPolicy);
  let routeGoal = searchPlan.resolvedGoal || latestUserMessage;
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
    // The plan was made for the limits the turn began with. What it says about searching is out of date after a new one.
    if (hasNewLimits(previous,policy)) guidance = '';
  }
  applyRestrictions([...graphState.promptTools, ...extras], prepared);
  let tools = graphState.promptTools.filter(tool => !revoked.has(tool.id)).map(tool => {
    const schema = tool.parametersSchema;
    const action = schema?.properties?.action;
    if (!analysisOnly || tool.id !== 'image' || !Array.isArray(action?.enum)) return tool;
    const choices = action.enum.filter(value => ['ocr','info','view'].includes(value));
    return {...tool, description:'Read image information or text only.', parametersSchema:{...schema, properties:{...schema.properties,
      action:{...action,enum:choices,description:choices.join(' | ')}}}};
  });
  // The connection's own search stands in while the engines refuse this computer's (engineRefusals.js). That can
  // begin in the middle of a turn, so each round looks again.
  const known = searchPlan.nativeSearchAvailable === true ? 'verified' : searchPlan.nativeSearchFallback === true ? 'builtin' : 'unknown';
  const searches = () => revoked.has('native_web_search') ? { connection: false, ownPutAway: false } : requestSearches({ hosted: known });
  const atStart = searches();
  const memberHosted = atStart.connection && (atStart.ownPutAway || !searchPlan.availableTools?.includes('web_search'));
  const eligible = teamTask || teamPlan || routingClosed(policy) ? null : internalRouteCatalog(
    [...tools.map(t => t.id), ...(memberHosted ? ['native_web_search'] : [])], internalRoleSuggestions(tools));
  // A role's own task ledger does not require creating a member.
  const canDelegate = activeAgentProfile?.capabilities?.delegate !== false &&
    context.capabilityScope?.capabilities?.delegate !== false && ambient.capabilityScope?.capabilities?.delegate !== false;
  let catalog = canDelegate ? eligible : null;
  if (catalog) tools.push({ id: ROUTE_NAME, name: ROUTE_NAME, description: catalog.definition.description, parametersSchema: catalog.definition.parameters });
  if (eligible) tools.push({ id: TASK_PROGRESS_NAME, name: TASK_PROGRESS_NAME, description: TASK_PROGRESS_START, parametersSchema: TASK_PROGRESS_DEFINITION.parameters });

  // Asking the user is the lead's own step; a member hands its open point over instead.
  if (!graphState.allowLiveSpeech && mayAsk(messages, { inputTokens })) {
    tools.push({ id: ASK_USER_NAME, name: ASK_USER_NAME, description: ASK_USER_DEFINITION.description, parametersSchema: ASK_USER_DEFINITION.parameters });
  }

  const sessionConfig = { ...delegatedModelConfig, ...(vision || {}), toolCalling: env.MELO_FUNCTION_CALLING || config.toolCalling };
  const protocol = toolProtocolFor(sessionConfig);
  const callIdScope = { callIds: new Set() };
  const deferral = createToolDeferral(tools, { enabled: env.MELO_DEFERRED_TOOLS !== '0' && config.deferredTools !== false, native: protocol !== 'xml' });
  const declaredTools = Object.freeze([...tools, ...(deferral ? [deferral.loaderTool] : []), ...(taskResultTool ? [taskResultTool] : [])]);
  const initial = new Set(graphState.visibleToolIds || []);
  if (taskResultTool) initial.add(taskResultTool.id);
  if (deferral) {
    initial.add(LOAD_TOOLS_NAME);
    tools = deferral.active;
  }
  const declared = new Map([...declaredTools, ...extras].map(tool => [tool.id, tool]));
  const initialToolIds = Object.freeze([...initial].filter(id => !revoked.has(id) && requestAllowsTool(declared.get(id) || id, policy)));
  let cached;
  let loaded = false;
  function beginEvaluation() {
    const index = tools.findIndex(tool => tool.id === TASK_PROGRESS_NAME);
    if (index < 0 || tools[index].description === TASK_PROGRESS_DEFINITION.description) return;
    tools = tools.slice();
    tools[index] = {...tools[index],description:TASK_PROGRESS_DEFINITION.description};
    cached = null;
  }
  function closeRouting() {
    if (!catalog) return;
    catalog = null;
    revoked.add(ROUTE_NAME);
    cached = null;
  }

  function restrictCatalog() {
    if (deferral && !deferral.restrict(revoked)) revoked.add(LOAD_TOOLS_NAME);
    if (!catalog) revoked.add(ROUTE_NAME);
    tools = tools.filter(t => !revoked.has(t.id)).map(t => t.id !== ROUTE_NAME ? t :
      { ...t, description:catalog.definition.description, parametersSchema:catalog.definition.parameters });
    cached = null;
  }

  function amend(supplements) {
    for (const entry of supplements) {
      const previous = policy;
      policy = narrowTurnPolicy(policy, amendmentLimits(entry.reading));
      applyRestrictions(declaredTools, previous);
      catalog = amendInternalCatalog(catalog, revoked);
    }
    routeGoal = [routeGoal, ...supplements.map(entry => entry.text)].join('\n');
    restrictCatalog();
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
      if (routingClosed(policy)) closeRouting();
      catalog = amendInternalCatalog(catalog, revoked);
      restrictCatalog();
    }
    const { connection: leadNativeSearch, ownPutAway } = searches();
    const resultsOffered = !!taskResultTool && !revoked.has(taskResultTool.id) &&
      requestAllowsTool(taskResultTool,policy) && !!taskResultTool.available();
    if (cached && cached.leadNativeSearch === leadNativeSearch && cached.ownPutAway === ownPutAway && cached.resultsOffered === resultsOffered) return cached;
    const barred = new Set(revoked), excluded = new Set(ownPutAway ? [...revoked, 'web_search'] : revoked);
    if (taskResultTool && !resultsOffered) excluded.add(taskResultTool.id);
    const visible = new Set(initialToolIds.filter(id => !excluded.has(id)));
    const offered = [...tools, ...(deferral?.offered() || []), ...(resultsOffered ? [taskResultTool] : [])].filter(t => !excluded.has(t.id));
    const roundSession = createFunctionCallingSession(sessionConfig, offered, callIdScope);
    const sections = present(promptSections, activeAgentProfile, policy, offered, roundSession, guidance, !!catalog, inputTokens);
    cached = Object.freeze({
      roundSession, sections, catalog, routeGoal, policy: current,
      leadNativeSearch, ownPutAway, resultsOffered,
      ledgerOffered: offered.some(t => t.id === TASK_PROGRESS_NAME), askOffered: offered.some(t => t.id === ASK_USER_NAME),
      dispatchContext: Object.freeze({ ...ambient, requestToolPolicy: current }),
      extraTools: Object.freeze(extras.filter(t => !excluded.has(t.id) && requestAllowsTool(t, policy))),
      allowedToolIdList: Object.freeze([...visible]), excludedTools: Object.freeze([...excluded]),
      isVisible: id => visible.has(id), isRestricted: id => barred.has(id),
    });
    return cached;
  }

  // Prefer reclaiming stale definitions to dropping a recent exchange. Never
  // forget a permission decision, call ID, receipt or native tool continuation.
  function fit(options, { allowLast = false } = {}) {
    while (true) {
      const { roundSession, sections } = round();
      try {
        const request = fitRequestContext({ ...options, sections, toolDefinitions: roundSession.definitions });
        if (!request.diagnostics.droppedMessages || !deferral?.releaseOldest({keepLast:true})) return { request, roundSession };
      } catch (error) {
        if (error?.code !== 'CONTEXT_BUDGET_EXCEEDED' || !deferral?.releaseOldest({keepLast:!allowLast})) throw error;
      }
      cached = null;
    }
  }

  return Object.freeze({
    declaredTools, initialToolIds, protocol,
    round, fit, amend, closeRouting, beginEvaluation, isPending: name => !!deferral?.isPending(name),
    load: deferral ? tc => {
      const outcome = deferral.load(tc.arguments?.names);
      if (outcome.loaded.length) loaded = true;
      return outcome;
    } : null,
    // Definitions loaded together are offered from the following request on.
    finishBatch(calls = []) {
      if (!deferral) return;
      for (const call of calls) deferral.touch(call.name);
      if (loaded) {
        deferral.completeIfCheaper(list => requiredPromptTokens({
          toolDefinitions: createFunctionCallingSession(sessionConfig, list).definitions,
        }));
        loaded = false;
        cached = null;
      }
    },
  });
}
