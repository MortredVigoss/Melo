import { extractTextUrls } from '../media/textUrls.js';
import { AGENT_LOOP_CONTRACT, contractRegExp } from '../loopContract.js';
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
// Handle a negated action within its own instruction, including disposal
// constructions (把…拿去搜). Do not consume a later affirmative clause.
const LOOKUP_CLAUSE = /[，,。！？!?;；\n]|[.](?=\s|$)|然后|但是|改为|而是|请(?=(?:直接|再|去|联网|上网|帮我|使用|搜|查|检索))|\b(?:but|instead|then|please)\b/iu;
const LOOKUP_VERB = /搜|查找|检索|查询|\b(?:search|google(?!\s+maps)|look up|web_search)\b/iu;
const LOOKUP_PREFIX = /^(?:再|继续|接着|进一步|对外|替我|给我|帮我|主动|擅自|私自|随意|直接|自行|自动|使用|通过|进行|发起|去|到|在|向|公开|外部|网络|全网|网上|在线|上网|联网|网页|互联网|任何|一切|的|尝试|试着|\s)*(?:搜|查找|检索|查询)/u;
function negatedLookup(instruction) {
  return instruction.split(LOOKUP_CLAUSE).some(clause =>
    clause.split('禁止').slice(1).some(action => {
      if (LOOKUP_PREFIX.test(action)) return true;
      // Match the object and its destination as a single operation. An
      // unrelated negative verb (e.g. 不要猜天气) cannot take this branch.
      return /^(?:再|继续|直接|擅自|随意|帮我|替我|给我|\s)*(?:把|将|拿|用|针对|基于|对|向|让|通过|使用|send\b|submit\b|upload\b|put\b)/iu.test(action)
        && LOOKUP_VERB.test(action);
    }));
}
const SEARCH_DENIAL = /禁止(?:(?:再|直接|去|自行|主动|自动|擅自|私自|发起|启动|外部|公开|(?:一切|所有|任何)(?:形式的?|类型的?|的)?|帮我|联网|上网|在线|全网|网页|网络|(?:从|到|去|在)(?:互联网|因特网|网络|全网|网)(?:上|中)?|网上)\s*){0,4}(?:(?:在|通过|使用|用|调用|进行|做)[^，,。！？;；\n]{0,18}|(?:\w+\s+){0,4})(?:搜|查找|检索|\b(?:search|find|google(?!\s+maps)|look up|web_search)\b)|\bno (?:web |online )?search(?:es|ing)?\b/iu;
const STOP_SEARCH = /禁止(?:再)?查(?:了)?(?=$|[\s，,。.!！？?；;])|(?:^|[，,。.!！？?；;\n])\s*(?:(?:请)?停止(?:搜索|查询|检索)|(?:please )?stop (?:searching|looking it up)\b)/iu;
const LINK_ONLY = /(?:只|仅)(?:看|读(?:取)?|根据|依据|基于|使用)(?:我提供的|这个|该|所给的)?(?:链接|网址|网页)|\bonly (?:use|read|open|fetch) (?:the |this |that |provided )*(?:link|url|webpage)\b/iu;
// A prohibition scoped to App UI is not revocation of public Web Search.
// Mask only the scoped clause for denial checks; preserve the original instruction.
const APP_SEARCH_DENIAL = /(?:不要|不用|不必|无需|禁止|别|不需要)\s*(?:再|直接|去)?\s*(?:(?:在|用|使用|打开|进入)\s*)?(?:(?:这个|该|目标|手机)\s*)?(?:(?:(?:哔哩哔哩|B站|YouTube|抖音|小红书|微信)\s*)?(?:App|应用|软件)(?:程序)?\s*(?:内|里|中|内部)?|手机屏幕(?:上)?)\s*(?:进行|来|去|做)?\s*(?:搜索|搜|查找|检索)|\b(?:do not|don['’]t|never|without|no need to)\s+(?:(?:search|find|look up)\s+(?:(?:in|inside|within|through|using|via)\s+(?:(?:the|this|target)\s+)?app\b|in-app\b)|(?:use|open|launch)\s+(?:(?:the|this|target|YouTube|Bilibili|Douyin)\s+)?app\s+to\s+(?:search|find|look up)\b)/giu;
const NETWORK_DENIAL = /不联网|不上网|\bno (?:internet|network|web)\b(?!\s+search)|禁止(?:(?:再|去|调用|使用|用|直接|自动|自行|擅自|主动)\s*){0,3}(?:联网|上网|浏览网页|访问网络|网络访问|(?:打开|点开|访问|阅读|浏览|读(?:取)?)\s*(?:(?:任何|所有|这个|该)?(?:链接|网址|网页|页面|网站)|https?:\/\/|www\.)|\b(?:browse|go online|(?:use|access)\s+(?:(?:the|any)\s+)?(?:internet|network|web)\b(?!\s+search)|(?:fetch|open|read)(?:\s+(?:(?:the|any|a|this)\s+)?(?:webpages?|websites?|pages?|urls?|links?)\b|\s*(?:https?:\/\/|www\.|(?=[,.;!?]|$)))))/iu;
const TOOLS_DENIAL = /禁止(?:(?:再|去|调用|使用|用)\s*)*(?:任何|所有|一切)?\s*(?:外部)?工具|\bno tools?\b|禁止(?:(?:use|using|call|calling|invoke|invoking)\s+)?(?:(?:any|the)\s+)?tools?\b/iu;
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
export function getRequestNetworkPolicy(text = '') {
  const masked = maskQuotedText(text);
  const instruction = currentInstruction(masked);
  const operands = withUrlOperands(text,masked);
  // Negation of forgetting / account login does not negate the next action.
  const scopeText = instruction.replace(guestPattern,'');
  const direct = scopeText.replace(NOT_A_DENIAL,'').replace(explicitDenial, '禁止');
  const contextOnly = CONTEXT_ONLY.test(direct);
  const toolsForbidden = TOOLS_DENIAL.test(direct.replace(DENY,'禁止'));
  const networkInstruction = operands === masked ? direct : currentInstruction(operands).replace(NOT_A_DENIAL,'').replace(explicitDenial, '禁止');
  const fetchForbidden = toolsForbidden || contextOnly || NETWORK_DENIAL.test(networkInstruction.replace(DENY,'禁止'));
  let appSearchForbidden = false;
  const publicSearchInstruction = direct.replace(APP_SEARCH_DENIAL, match => { appSearchForbidden = true; return ' '.repeat(match.length); }).replace(DENY,'禁止');
  return {
    instruction,
    ...(scopeText!==instruction?{publicSocialOnly:true}:{}),
    contextOnly,
    toolsForbidden,
    fetchForbidden,
    searchForbidden: fetchForbidden || negatedLookup(publicSearchInstruction) || SEARCH_DENIAL.test(publicSearchInstruction) ||
      STOP_SEARCH.test(publicSearchInstruction) || LINK_ONLY.test(direct),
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

/** Same user restrictions at catalog and execution boundaries, including members. */
export function requestAllowsTool(tool, policy = {}, args) {
  if (policy.toolsForbidden) return false;
  const id = typeof tool === 'string' ? tool : String(tool?.id || '');
  if (policy.publicSocialOnly && /^mcp:melo-(?:douyin|xiaohongshu):/.test(id)) return false;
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
  const network = /^mcp:melo-(?:douyin|xiaohongshu|public-media):/.test(id) || /^(?:web_search|fetch_url|open_url|web_screenshot|browser_.*)$/.test(id);
  if (policy.fetchForbidden && network) return false;
  if (policy.searchForbidden && (id === 'web_search' || id === 'native_web_search' || tool?.searchDiscovery === true || /^mcp:melo-(?:douyin|xiaohongshu|public-media):search_/.test(id))) return false;
  return true;
}
