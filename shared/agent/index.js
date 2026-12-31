import { usageBudget } from './usageBudget.js';
import { taskEvaluationOperation } from './taskEvaluation.js';
import { calculateNumber } from './arithmetic.js';
import { internalRouting } from './internalRouting.js';
import { deliveryOperation } from './limitDelivery.js';
import { pagePassages } from './pageWindow.js';
import { extractTextUrls } from './media/textUrls.js';
import { localeOperation } from './locale.js';
import { familyReading } from './interpretation/reading.js';
import { modelCapabilityOperation } from './modelCapabilities.js';
import { PROVIDER_DEFAULTS } from './providerDefaults.js';
import { runTaskReplay } from './taskReplay.js';
import { dispatchView, dispatchPlan, dispatchCheckpoint, restoreDispatch } from './dispatchPlan.js';
import { CORE_VERSION, startTurn, advanceTurn, turnStopReply } from './turn.js';
import { planRequest } from './search.js';
import { toolCatalog, validateCommonTool, normalizeRuntimeConfig, normalizeSearchResponse, normalizeFetchedPage, searchRequest, boardSkillsRequest, normalizeBoardSkillsResponse } from './tools.js';
import { connectionIdentity, hostedCapability, hostedSearchReceipt, hostedSearchProof } from './hostedSearch.js';
import { executionScene, executionContext, publicReasoning } from './execution.js';
import { sessionEvents } from '../../src/shared/sessionEvents.js';
import { parseReplyDocument, replyPresentation } from '../../src/shared/replyDocument.js';
import { topicDividers } from '../../src/shared/conversationTopics.js';
import { budgetOperation } from './policyBridge.js';
import { repeatOperation } from './repeatGuard.js';
import { completionResult, completionObservation, teamCompletion } from './completion.js';
import { AGENT_LOOP_CONTRACT } from './loopContract.js';
import { finishingRules } from './openClaim.js';
import { resolveLoopLimits } from './loopLimits.js';
import { modelRetry } from './modelRetry.js';
import { goalOperation } from './goal.js';
import { askUserOperation } from './askUser.js';
import { toolEffect } from './toolEffects.js';
import { PHONE_POLICY, phonePolicy } from './phonePolicy.js';
import { mediaAppLink } from './media/appLinks.js';
import { organizerCommand, ORGANIZER_TOOLS } from './organizer.js';
import { workflowCatalog, prepareWorkflowCall, formatWorkflowCatalog } from './workflows.js';
import { traceOperation, tracedStart, tracedAdvance } from './trace.js';
import { contextCost, contextPlan, contextWirePlan, historyPage } from './context.js';
import { turnLifecycle } from './turnLifecycle.js';
import { interpretationOperation } from './interpretation/operation.js';

// A reading holds for the message it was made of. For any other it counts as
// one that did not arrive, which can lead to a question but never to a permission.
function ownReading(interpretation, text) {
  if (!interpretation || typeof interpretation !== 'object') return undefined;
  if (interpretation.ok !== true || String(interpretation.text ?? '').trim() === String(text ?? '').trim()) return interpretation;
  return { modes: interpretation.modes, ok: false, reason: 'OTHER_MESSAGE' };
}

export function evaluate(input) {
  try {
    if (!input || input.version !== CORE_VERSION) throw Object.assign(new Error('Unsupported Core protocol.'), { code: 'PROTOCOL_VERSION' });
    if (input.interpretation && input.text !== undefined) input = { ...input, interpretation: ownReading(input.interpretation, input.text) };
    if (input.request?.interpretation) input = { ...input, request: { ...input.request, interpretation: ownReading(input.request.interpretation, input.request.text) } };
    let value;
    switch (input.op) {
      case 'taskReplay': value = runTaskReplay(input.dataset); break;
      case 'turnLifecycle': value = turnLifecycle(input); break;
      case 'textUrls': value = extractTextUrls(input.text); break;
      case 'interpretation': value = interpretationOperation(input); break;
      case 'organizerNames': value = ORGANIZER_TOOLS.map(tool => tool.name); break;
      case 'organizer': value = organizerCommand(input.command); break;
      case 'trace': value = traceOperation(input); break;
      case 'dispatchPlan': value = dispatchPlan(input.control ?? dispatchView(input.state),input.facts); break;
      case 'dispatchView': value = dispatchView(input.state); break;
      case 'dispatchCheckpoint': value = dispatchCheckpoint(input.state,input.journal); break;
      case 'restoreDispatch': value = restoreDispatch(input.state,input.saved); break;
      case 'tracedStart': value = tracedStart(input.turn); break;
      case 'tracedAdvance': value = tracedAdvance(input.state, input.event, input.now); break;
      case 'hello': value = { version: CORE_VERSION, runtime: 'melo-local-core', portable: true }; break;
      case 'mediaLink': value = mediaAppLink(input.url, { sources: input.sources, requireSource: input.requireSource === true }); break;
      case 'contextCost': value = contextCost(input.text); break;
      case 'contextPlan': value = contextPlan(input.context); break;
      case 'contextWirePlan': value = contextWirePlan(input.context); break;
      case 'historyPage': value = historyPage(input.page); break;
      case 'loopLimits': value = resolveLoopLimits(input.limits); break;
      case 'usageBudget': value = usageBudget(input); break;
      case 'modelRetry': value = modelRetry(input); break;
      case 'budget': value = JSON.parse(JSON.stringify(budgetOperation(input))); break;
      case 'repeat': value = repeatOperation(input); break;
      case 'completion': value = completionResult(input.completion); break;
      case 'teamCompletion': value = teamCompletion(input.team); break;
      case 'locale': value = localeOperation({ ...input, readLanguage: familyReading(input.interpretation, 'intent')?.replyLanguage }); break;
      case 'providerDefaults': value = PROVIDER_DEFAULTS; break;
      case 'modelCapabilities': value = modelCapabilityOperation(input); break;
      case 'loopPolicy': value = { ...AGENT_LOOP_CONTRACT.loop, finishingInstructions: finishingRules({ ask: input.ask === true, next: input.next === true }) }; break;
      case 'delivery': value = deliveryOperation(input); break;
      case 'goal': value = goalOperation(input); break;
      case 'askUser': value = askUserOperation(input); break;
      case 'toolEffect': value = toolEffect(input.name, input.arguments, input.declaration); break;
      case 'phonePolicy': value = typeof input.background === 'boolean' ? phonePolicy({ background: input.background }) : PHONE_POLICY; break;
      case 'completionObservation': value = completionObservation(input.observation); break;
      case 'calculate': value = calculateNumber(input.arguments); break;
      case 'taskEvaluation': value = taskEvaluationOperation(input); break;
      case 'internalRouting': value = internalRouting(input); break;
      case 'plan': value = planRequest(input.request); break;
      case 'workflowCatalog': value = workflowCatalog(input.catalog); break;
      case 'workflowCatalogText': value = formatWorkflowCatalog(input.entries); break;
      case 'workflowCall': value = prepareWorkflowCall(input.call); break;
      case 'catalog': value = toolCatalog(input.names); break;
      case 'validateTool': value = validateCommonTool(input.name, input.arguments); break;
      case 'config': value = normalizeRuntimeConfig(input.config); break;
      case 'scene': value = executionScene(input); break;
      case 'executionContext': value = executionContext(input.scenes); break;
      case 'sessionEvents': value = sessionEvents(input.scene); break;
      case 'publicReasoning': value = publicReasoning(input.items); break;
      case 'replyDocument': value = parseReplyDocument(input.text); break;
      case 'topicDividers': value = topicDividers(input.messages); break;
      case 'replyPresentation': value = replyPresentation(input.text); break;
      case 'searchResult': value = normalizeSearchResponse(input.result, input.observation); break;
      case 'searchRequest': value = searchRequest(input.arguments, input.config); break;
      case 'boardSkillsRequest': value = boardSkillsRequest(input.arguments, input.config, input.kind); break;
      case 'boardSkillsResult': value = normalizeBoardSkillsResponse(input.result, input.observation); break;
      case 'pagePassages': value = pagePassages(input.text, input.find, input.maxChars); break;
      case 'pageResult': value = normalizeFetchedPage(input.result, input.observation); break;
      case 'connectionIdentity': value = connectionIdentity(input.connection); break;
      case 'hostedCapability': value = hostedCapability(input.proof, input.fingerprint, input.now); break;
      case 'hostedReceipt': value = hostedSearchReceipt(input.response); break;
      case 'hostedProof': value = hostedSearchProof(input); break;
      case 'stopReply': value = turnStopReply(input.reason, input.text, input.locale); break;
      case 'start': value = startTurn(input.turn); break;
      case 'advance': value = advanceTurn(input.state, input.event, input.now); break;
      default: throw Object.assign(new Error('Unknown Core operation.'), { code: 'UNKNOWN_OPERATION' });
    }
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error: { code: error.code || 'CORE_ERROR', message: error.message } };
  }
}

// A cut inside an emoji leaves half a surrogate pair in a string. JSON.stringify writes it as an escape that
// the iPhone's JSON parser rejects, and the result of the whole operation was lost with it: an answer that
// had been written could fail at its check. With the u flag the class matches only unpaired halves.
const HALF_PAIR = /[\uD800-\uDFFF]/u, HALF_PAIRS = /[\uD800-\uDFFF]/gu;
const wellFormed = (key, value) => typeof value === 'string' && HALF_PAIR.test(value) ? value.replace(HALF_PAIRS, '\uFFFD') : value;
export function evaluateJSON(json) {
  if (typeof json !== 'string' || json.length > 64_000_000) return JSON.stringify({ ok: false, error: { code: 'INPUT_LIMIT', message: 'Core input exceeds its JSON budget.' } });
  try {
    const input = JSON.parse(json);
    // The local accounting journal grows independently of any model context.
    // Keep the existing model/tool envelope limit; bound the durable ledger separately.
    if (json.length > 2_000_000 && input.op !== 'usageBudget') return JSON.stringify({ok:false,error:{code:'INPUT_LIMIT',message:'Core input exceeds its JSON budget.'}});
    return JSON.stringify(evaluate(input), wellFormed);
  }
  catch { return JSON.stringify({ ok: false, error: { code: 'INVALID_JSON', message: 'Core input is not valid JSON.' } }); }
}
