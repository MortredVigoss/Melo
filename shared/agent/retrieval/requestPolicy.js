import { extractTextUrls } from '../media/textUrls.js';
import { connectorTraits } from '../media/connectorTraits.js';
import { AGENT_LOOP_CONTRACT, contractRegExp } from '../loopContract.js';
import { deniedByLimits } from './toolNeeds.js';
import { currentInstruction, instructionSteps, maskedInstruction, withUrlOperands } from './instructionText.js';

export function maskQuotedText(value = '') { return maskedInstruction(value); }

const TRANSLATION_EXCLUDED_PATTERN = contractRegExp(AGENT_LOOP_CONTRACT.intent.patterns.translationExcluded);
const TRANSLATION_PATTERN = contractRegExp(AGENT_LOOP_CONTRACT.intent.patterns.translation);

// Normalize explicit Chinese prohibitions once, before separating an
// in-app search from public discovery. “不得不” is an affirmative.
const explicitDenial = /严禁|切勿|不得(?!不)|不允许|不准|不可以|不许|请勿/gu;
const NEGATED_ACTION = /(?:不要|不用|不必|无需|禁止|别|不需要)[^，,。！？;；\n]{0,20}(?:搜|查找|检索|运行|执行|调用|构建|联网|上网|打开|访问)|\b(?:do not|don['’]t|never|without|no need to)\s+(?:\w+\s+){0,3}(?:search|find|grep|run|execute|call|build|browse|fetch|open|access)\b/iu;
// Match the action the user negated. Keep a provider/method on that
// action ("don't use X to search"), but stop at an independent command.
const DENY = /(?:不要|不用|不必|无需|禁止|不需要|不许|请勿|(?<![分识区特])别(?!人|的|处)|\b(?:do not|don['’]t|never|without|no need to)\b)\s*/giu;
const NOT_A_DENIAL = /(?:别|不要|切勿|请勿)忘(?:了|记)?|\b(?:do not|don['’]t|never) forget to\b/giu;
// Objects and modifiers don't terminate a denial. Split independent
// instructions before classifying the actions inside the denied clause.
const CLAUSE_END = /[，,。！？!?;；\n]|[.](?=\s|$)|然后|但是|改为|而是|(?<!申)请(?!勿|求|示|教|假|客)|\b(?:but|instead|then|please)\b/iu;
const LOOKUP = /搜|查找|检索|查询|查一下|(?:在|去)?网上查|\b(?:search(?:es|ing)?|find|google(?!\s+maps)|look up|looking up|web_search)\b/iu;
const NETWORK_ACTION = /联\s*网|上\s*网|浏览网页|网络访问|(?:访问|使用|连接|接入)\s*(?:任何|所有)?\s*(?:外部|公共)?\s*(?:互联网|网络|外网)|(?:打开|点开|点击|访问|阅读|浏览|读(?:取)?)\s*(?:(?:任何|所有|一切|以下|下列|[这那此该上](?:些|个|条|述)?)?\s*(?:外部|外网|我提供的|提供的|给出的)?\s*(?:链接|网址|网页|页面|网站)|https?:\/\/|www\.)|\b(?:browse|browsing|go online|going online|(?:use|using|access|accessing)\s+(?:(?:the|any|a|public|external)\s+)*(?:internet|network|web)\b(?!\s+search)|(?:fetch|open|read|visit|access)(?:\s+(?:(?:the|any|a|this|that|external|provided)\s+)?(?:webpages?|websites?|pages?|urls?|links?)\b|\s*(?:https?:\/\/|www\.|$)))/iu;
// Require an action on requests. A request mentioned as the subject of
// a search or a configuration change is not a ban on opening a supplied URL.
const SEND_REQUEST = /(?:发起|发出|发送|进行|执行|产生)\s*(?:任何|一切|新的|额外的)?\s*(?:外部)?\s*(?:网络|https?)\s*请求|(?:发送|传|发)(?:到|至)网上|\b(?:send|make|issue|perform|initiate)(?:\s+(?:any|a|an|new|more|additional|external))*\s+(?:network|https?)\s+requests?\b/iu;
const TOOLS_ACTION = /(?:^(?:再|继续)*|使用|调用|启用|动用|用|运行)\s*(?:(?:任何|所有|一切|任意)\s*(?:一个|一种|的)?)?\s*(?:外部|第三方)?\s*工具|(?:^|\b(?:use|using|call|calling|invoke|invoking)\s+)(?:(?:any|the|all|external|third[- ]party)\s+)*tools?\b/iu;
// A local-only restriction must not suppress an explicitly requested
// web search. Carry it separately so later network restrictions can add to it.
const LOCAL_TOOLS = /(?:^(?:再|继续)*|使用|调用|启用|动用|用|运行)\s*(?:(?:任何|所有|任意|一切)\s*(?:的)?)?\s*(?:本地|本机|设备端)\s*工具|(?:^|\b(?:use|using|call|calling|invoke|invoking)\s+)(?:(?:any|the|all)\s+)*(?:local|on-device)\s+tools?\b/iu;
function deniedActions(instruction) {
  const denied = [];
  const clauses = instruction.replace(DENY,'禁止')
    .replace(/禁止(?:停止|stop\b)/giu,'')
    .replace(/\bstop\s+(searching|looking it up)\s+and\s+/giu,'禁止$1,')
    .replace(/停止|\bstop\b/giu,'禁止').split(CLAUSE_END);
  for (const clause of clauses) {
    for (const part of clause.split('禁止').slice(1)) {
      // A sequencing word following a separate verb starts a new command.
      // Leading 再/直接 ("不要再搜索") still modifies the prohibition.
      const boundary = part.search(/(?:再|直接|接着)(?=去|查|搜|联|上|用|打|访|检)/u);
      const independent = boundary > 0 && /打开|删除|删掉|写错|弄错|猜|下载|关闭|修改/u.test(part.slice(0,boundary));
      const action = (independent ? part.slice(0,boundary) : part).trim();
      if (action) denied.push(action);
    }
  }
  return denied;
}
const LINK_ONLY = /(?:只|仅)(?:看|读(?:取)?|根据|依据|基于|使用)(?:我提供的|这个|该|所给的)?(?:链接|网址|网页)|\bonly (?:use|read|open|fetch) (?:the |this |that |provided )*(?:link|url|webpage)\b/iu;
// A prohibition scoped to App UI is not revocation of public Web Search.
// Mask only the scoped clause for denial checks; preserve the original instruction.
// The app must be the object of a surface preposition. Neither app names
// nor action verbs inside a web query authorize screen control.
const APP_TARGET = /(?:(?:(?!(?:搜|查|找|检索|推荐|如何|哪些|什么|怎么|可以|能否|不要|禁止))[\p{L}\p{N} ._-]){0,32}(?:App|应用(?:程序)?|客户端|软件)|(?:这个|该|目标|手机)?(?:哔哩哔哩|B站|YouTube|抖音|小红书|微信|美团|大众点评|Google Maps|谷歌地图|手机屏幕))(?:\s*(?:内部|内|里|中|上))?/.source;
const APP_OPERATION = APP_TARGET + /\s*(?:帮我|进行|来|去|做)?\s*(?:搜索|搜|查找|查询|查|找|推荐|检索)/.source;
const EN_APP = /(?:(?:the|this|target|my)\s+)?(?:(?:[\p{L}\p{N}_-]+\s+){0,5}app|wechat|xiaohongshu|tiktok|google maps|youtube|bilibili|douyin)\b/.source;
const EN_SURFACE = /(?:in|inside|within|through|using|via|on)\s+/.source + EN_APP;
const APP_SEARCH_REQUEST = new RegExp(
  /^(?:(?:现在|这次|那就|请|帮我|麻烦|先|再|只|然后)\s*)*(?:在|用|使用|打开|进入)\s*/.source + APP_OPERATION +
  '|'+ /^(?:(?:please|now|can you|could you)\s+)*(?:search|find|look up)\b(?!\s+(?:the\s+)?(?:web|internet|websites?|online)\b).{0,64}?\b/.source + EN_SURFACE +
  '|' + /^(?:please\s+)?(?:open|use|launch)\s+/.source + EN_APP + /\s+to\s+(?:search|find|look up)\b/.source, 'iu');
export function requestsAppSearch(instruction) {
  return instructionSteps(instruction).some(step => APP_SEARCH_REQUEST.test(step));
}
const APP_SEARCH_DENIAL = new RegExp(
  /(?:不要|不希望|不想|不用|不必|无需|禁止|别|不需要)\s*(?:再|直接|去)?\s*(?:(?:在|用|使用|打开|进入)\s*)?/.source + APP_OPERATION +
  '|' + /\b(?:do not|don['’]t|never|without|no need to)\s*/.source +
  '(?:(?:search|find|look up)\\s+(?:in-app\\b|' + EN_SURFACE +
  ')|(?:use|open|launch)\\s+' + EN_APP + '\\s+to\\s+(?:search|find|look up)\\b)', 'giu');
const CONTEXT_ONLY = /(?:仅|只)(?:凭|根据|依据|基于|使用)[^，,。！？;；\n]{0,16}(?:对话|上下文|基础知识|已给出的文字|提供的文本|提供的正文)|\b(?:only (?:use|using)|based only on)\s+(?:(?:this|our)\s+(?:chat|conversation|text)|the (?:provided|supplied)\s+(?:text|transcript))\b/iu;
const LOCAL_SEARCH = /^(?:(?:please|can you|could you)\s+)?(?:rg|grep|ripgrep)\b|\b(?:search|find)\s+(?:the |this )?(?:workspace|repo(?:sitory)?|codebase|local files)\b|\b(?:search|find)\b[^\n]*\b(?:in|within)\s+(?:the |this )?(?:workspace|repo(?:sitory)?|codebase)\b|(?:在|从|对)(?:当前|这个|本地)?(?:工作区|仓库|项目|代码库|本地文件)[^。！？\n]{0,16}(?:搜|查找|检索)|(?:搜索|查找|检索)(?:当前|这个|本地)?(?:工作区|仓库|代码库)/iu;

export function isExplicitLocalSearch(text = '') {
  return localOnly(maskQuotedText(text));
}

function localOnly(instruction) {
  if (NEGATED_ACTION.test(instruction.replace(explicitDenial, '禁止')) || !LOCAL_SEARCH.test(instruction)) return false;
  // A repository lookup can be one step of a larger task. Its scope
  // must not disable web research explicitly requested in another step.
  return !instructionSteps(instruction).some(step => !LOCAL_SEARCH.test(step) &&
    /联网|上网|搜索|查找|查一下|^查|\b(?:web|online|search|look up|find)\b/iu.test(step));
}

const guestPattern=/(?:不用|无需|不必|不需要|不要|不)\s*(?:扫码)?登录|免登录|without (?:logging|signing) in|no login/giu;
// Routing can consider an independent public request without treating the
// forbidden app operation itself as a request. Keep the policy text intact.
// Strip only for routing. The policy still sees the entire instruction,
// including prohibitions attached to the object of a denied app search.
const DENIED_APP_CLAUSE = new RegExp('(?:' + APP_SEARCH_DENIAL.source +
  ')' + /(?:(?!然后|改用|请用|请(?:搜|查)|\b(?:instead|but|then)\b)[^，,。.!！？?；;\n])*/.source, 'giu');
export function lookupInstruction(policy) {
  return policy.appSearchForbidden
    ? policy.instruction.replace(explicitDenial, '禁止').replace(DENIED_APP_CLAUSE, ' ')
    : policy.instruction;
}

export function getRequestNetworkPolicy(text = '') {
  const masked = maskQuotedText(text);
  const instruction = currentInstruction(masked);
  const operands = withUrlOperands(text,masked);
  // Negation of forgetting / account login does not negate the next action.
  const scopeText = instruction.replace(guestPattern,'');
  const direct = scopeText.replace(NOT_A_DENIAL,'').replace(explicitDenial, '禁止');
  const contextOnly = CONTEXT_ONLY.test(direct);
  const networkInstruction = operands === masked ? direct : currentInstruction(operands).replace(NOT_A_DENIAL,'').replace(explicitDenial, '禁止');
  let appSearchForbidden = false;
  const publicInstruction = direct.replace(APP_SEARCH_DENIAL, match => { appSearchForbidden = true; return ' '.repeat(match.length); });
  const prohibited = deniedActions(publicInstruction);
  // Keep restrictions from the masked instruction even when an eligible
  // quoted URL is then restored to resolve a direct object.
  const networkClauses = operands === masked ? prohibited : [...prohibited, ...deniedActions(networkInstruction)];
  const toolsForbidden = /(?:任何|所有|一切|任意)\s*工具\s*(?:都|也)?\s*(?:不要|禁止|别|不许|不能)\s*(?:使用|用|调用)|\bno (?:(?:external|third[- ]party) )?tools?\b/iu.test(direct) || prohibited.some(action => TOOLS_ACTION.test(action));
  const localToolsForbidden = /\bno (?:local|on-device) tools?\b/iu.test(direct) || prohibited.some(action => LOCAL_TOOLS.test(action));
  const fetchForbidden = toolsForbidden || contextOnly || /不联网|不上网|\bno (?:internet|network|web)\b(?!\s+search)/iu.test(networkInstruction)
    || networkClauses.some(action => NETWORK_ACTION.test(action) || SEND_REQUEST.test(action));
  return {
    instruction,
    ...(scopeText!==instruction?{publicSocialOnly:true}:{}),
    contextOnly,
    ...(localToolsForbidden ? {localToolsForbidden:true} : {}),
    toolsForbidden,
    fetchForbidden,
    searchForbidden: fetchForbidden || LINK_ONLY.test(direct) || /\bno (?:(?:external|public|web|online) )*search(?:es|ing)?\b/iu.test(publicInstruction)
      || prohibited.some(action => LOOKUP.test(action) || /^(?:再)?查(?:了)?$/u.test(action)),
    appSearchForbidden,
    localSearch: localOnly(instruction),
  };
}

// A quoted URL is data unless the surrounding instruction asks to use it.
// Bare links keep the existing paste-to-read behavior.
export function requestUrls(text = '') {
  const policy = getRequestNetworkPolicy(text);
  if (policy.fetchForbidden) return [];
  const explicitRead = /(?:^|[，。；！？\n]\s*)(?:请帮我|帮我|麻烦|请)?\s*(?:打开|访问|读取|浏览)|(?:打开|访问|读取|读一下|总结|概括|浏览|解析|提取|查看|分析)(?:.{0,16})(?:链接|网址|网页|页面|文章)|(?:打开|访问|读取|总结|浏览)[\s，。！？.!?]*$|(?:^|[.!?;\n]\s*)(?:(?:please|can you|could you)\s+)*(?:open|visit|read|fetch|summari[sz]e|browse|extract|analy[sz]e)\b/iu.test(policy.instruction.trim());
  if (isTranslationRequest(text) && !explicitRead) return [];
  return extractTextUrls(currentInstruction(withUrlOperands(text)));
}

export function isExplicitActionRequest(text = '') {
  const instruction = maskQuotedText(text).trim();
  if (NEGATED_ACTION.test(instruction.replace(explicitDenial, '禁止'))) return false;
  return /^(?:(?:please|can you|could you|would you)\s+)*(?:run|execute|show|list|invoke|call|use|search|find|rg|grep|ripgrep)\b|^(?:请|麻烦|帮我|请帮我)?\s*(?:运行|执行|查看|列出|显示|调用|使用|在|从|搜索|查找|检索)|^(?:git status|npm run build|pwd|ls)\s*[.!。！]?$/iu.test(instruction);
}

export function isTranslationRequest(text = '') {
  const instruction = maskQuotedText(text);
  if (TRANSLATION_EXCLUDED_PATTERN.test(instruction)) return false;
  return TRANSLATION_PATTERN.test(instruction);
}

export function requiresSkillToolContext(skills = [], text = '') {
  const query = String(text).toLowerCase();
  return skills.some(skill => {
    // User-selected custom workflows remain authoritative. Built-ins are
    // available by default, not mandatory for every standalone calculation.
    if (skill.source !== 'built-in') return true;
    const needles = [skill.id, skill.name, ...(skill.triggers || [])];
    return needles.some(value => typeof value === 'string' && value.trim().length >= 2 && query.includes(value.trim().toLowerCase()));
  });
}

export function selectToolContextPolicy({ text = '', policy } = {}) {
  return (policy || getRequestNetworkPolicy(text)).toolsForbidden
    ? { mode: 'none', reason: 'user-disabled-tools' }
    : { mode: 'full', reason: 'authorized-tools-available' };
}

const NETWORK=new Set(['web_search','fetch_url','web_screenshot','media_api','translate','browser_open','browser_snapshot','browser_click','browser_fill','browser_wait_for','browser_close']);
export const networkToolId = id => NETWORK.has(id);

/** Whether this tool, or this call of it, goes online. */
export function usesNetwork(tool, args) {
  const id = typeof tool === 'string' ? tool : String(tool?.id || '');
  // The engine is chosen in the settings unless the call names the local one.
  const generated = id === 'image' && args?.action === 'generate' && String(args.engine).toLowerCase() !== 'sdcpp';
  if (networkToolId(id) || ['remote_media', 'native_web_search', 'image_generation'].includes(id) || generated || connectorTraits(id)?.network === true || /^(?:open_url|browser_.*)$/.test(id)) return true;
  let needed = tool?.capability;
  if (typeof needed === 'function') { if (args === undefined) return false; try { needed = needed(args); } catch { return true; } }
  return [needed?.anyOf ?? needed].flat().includes('network');
}

/** Whether this call produces new media. Changing a file on this device does not. */
export function producesMedia(tool, args) {
  const id = String(tool?.id || '');
  if (id === 'image') return args?.action === 'generate';
  let needed = tool?.capability;
  if (typeof needed === 'function') try { needed = needed(args); } catch { return true; }
  return id === 'image_generation' || [needed?.anyOf ?? needed].flat().includes('generateMedia');
}

/** A feature the provider runs inside its own request goes online without a call the user could be asked about. */
export const hostedToolAllowed = (id, policy = {}) => policy.networkUnconfirmed !== true && !(id === 'image_generation' && policy.mediaUnconfirmed === true) && requestAllowsTool(id, policy);

/** Same user restrictions at catalog and execution boundaries, including members. */
export function requestAllowsTool(tool, policy = {}, args) {
  if (policy.toolsForbidden) return false;
  const id = typeof tool === 'string' ? tool : String(tool?.id || '');
  if (deniedByLimits(typeof tool === 'string' ? undefined : tool, id, policy, args)) return false;
  // The same holds for these two wherever they are checked.
  if (policy.networkUnconfirmed && ['native_web_search', 'remote_media'].includes(id)) return false;
  if (policy.imageAnalysisOnly && (id === 'image_generation' ||
      (id === 'image' && args !== undefined && !['ocr','info'].includes(args?.action)))) return false;
  const connector = connectorTraits(id);
  if (policy.publicSocialOnly && (id === 'remote_media' || connector?.account)) return false;
  if (policy.fetchForbidden && tool?.capability != null) {
    // Catalogs have no concrete action. At dispatch a dynamic declaration
    // must resolve successfully, including every required capability.
    const dynamic = typeof tool.capability === 'function';
    if (!dynamic || args !== undefined) {
      let required;
      try { required = dynamic ? tool.capability(args) : tool.capability; }
      catch { return false; }
      if (Array.isArray(required)) {
        if (!required.length || required.some(key => typeof key !== 'string' || key === 'network')) return false;
      } else if (Array.isArray(required?.anyOf)) {
        if (!required.anyOf.some(key => typeof key === 'string' && key !== 'network')) return false;
      } else if (required !== null && (typeof required !== 'string' || required === 'network')) return false;
    }
  }
  const remoteImage = id === 'image' && args?.action === 'generate' && args.engine && !['auto','sdcpp'].includes(String(args.engine).toLowerCase());
  const network = networkToolId(id) || id === 'remote_media' || id === 'native_web_search' || id === 'image_generation' || remoteImage || connector?.network === true || /^(?:open_url|browser_.*)$/.test(id);
  if (policy.fetchForbidden && network) return false;
  if (policy.localToolsForbidden && !network) return false;
  const mediaDiscovery = id === 'media_api' && String(args?.operation || '').startsWith('search_');
  if (policy.searchForbidden && (mediaDiscovery || id === 'web_search' || id === 'native_web_search' || tool?.searchDiscovery === true || connector?.discovery)) return false;
  return true;
}
