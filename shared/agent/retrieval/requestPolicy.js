import { extractTextUrls } from '../media/textUrls.js';
import { AGENT_LOOP_CONTRACT, contractRegExp } from '../loopContract.js';

// Mask quoted data without changing offsets used to extract command arguments.
// Quoted-text mask and translation patterns are shared with the iPhone intent
// rules (shared/protocol/agent-loop.json).
const QUOTED_TEXT_PATTERN = contractRegExp(AGENT_LOOP_CONTRACT.intent.patterns.quotedText, 'g');
const TRANSLATION_EXCLUDED_PATTERN = contractRegExp(AGENT_LOOP_CONTRACT.intent.patterns.translationExcluded);
const TRANSLATION_PATTERN = contractRegExp(AGENT_LOOP_CONTRACT.intent.patterns.translation);

export function maskQuotedText(value = '') {
  return String(value).replace(QUOTED_TEXT_PATTERN, match => ' '.repeat(match.length));
}

const NEGATED_ACTION = /(?:不要|不用|不必|无需|禁止|别|不需要)[^，,。！？;；\n]{0,20}(?:搜|查找|检索|运行|执行|调用|构建|联网|上网|打开|访问)|\b(?:do not|don['’]t|never|without|no need to)\s+(?:\w+\s+){0,3}(?:search|find|grep|run|execute|call|build|browse|fetch|open|access)\b/iu;
const APP_SEARCH_DENIAL = /(?:不要|不用|不必|无需|禁止|别|不需要)\s*(?:再|直接|去)?\s*(?:(?:在|用|使用|打开|进入)\s*)?(?:(?:这个|该|目标|手机)\s*)?(?:(?:(?:哔哩哔哩|B站|YouTube|抖音|小红书|微信)\s*)?(?:App|应用|软件)(?:程序)?\s*(?:内|里|中|内部)?|手机屏幕(?:上)?)\s*(?:进行|来|去|做)?\s*(?:搜索|搜|查找|检索)|\b(?:do not|don['’]t|never|without|no need to)\s+(?:(?:search|find|look up)\s+(?:(?:in|inside|within|through|using|via)\s+(?:(?:the|this|target)\s+)?app\b|in-app\b)|(?:use|open|launch)\s+(?:(?:the|this|target|YouTube|Bilibili|Douyin)\s+)?app\s+to\s+(?:search|find|look up)\b)/iu;
const LOCAL_SEARCH = /^(?:(?:please|can you|could you)\s+)?(?:rg|grep|ripgrep)\b|\b(?:search|find)\s+(?:the |this )?(?:workspace|repo(?:sitory)?|codebase|local files)\b|\b(?:search|find)\b[^\n]*\b(?:in|within)\s+(?:the |this )?(?:workspace|repo(?:sitory)?|codebase)\b|(?:在|从|对)(?:当前|这个|本地)?(?:工作区|仓库|项目|代码库|本地文件)[^。！？\n]{0,16}(?:搜|查找|检索)|(?:搜索|查找|检索)(?:当前|这个|本地)?(?:工作区|仓库|代码库)/iu;

export function isExplicitLocalSearch(text = '') {
  const instruction = maskQuotedText(text);
  return !NEGATED_ACTION.test(instruction) && LOCAL_SEARCH.test(instruction);
}

// Never strip tools based on regex negation words (TOOLS_DENIAL / NETWORK_DENIAL / SEARCH_DENIAL).
// Give the model the full authorized tool set and let it respect user intent from the message itself.
export function getRequestNetworkPolicy(text = '') {
  const instruction = maskQuotedText(text);
  return {
    instruction,
    contextOnly: false,
    toolsForbidden: false,
    fetchForbidden: false,
    searchForbidden: false,
    appSearchForbidden: APP_SEARCH_DENIAL.test(instruction),
    localSearch: isExplicitLocalSearch(text),
  };
}

const URL_PREFETCH_DENIAL = /不联网|不上网|(?:不要|不用|不必|无需|禁止|别|不需要)\s*(?:再|去|调用)?\s*(?:联网|上网|浏览网页|访问网络|(?:打开|访问|读取)(?:(?:任何|所有|这个|该)?(?:链接|网址|网页|网站)|\s*(?:https?:\/\/|www\.)))|\b(?:do not|don['’]t|never|without)\s+(?:browse|go online|access\s+(?:(?:the|any)\s+)?(?:internet|network|web)|(?:fetch|open|read)(?:\s+(?:(?:the|any|a|this)\s+)?(?:webpages?|websites?|pages?|urls?|links?)\b|\s*(?:https?:\/\/|www\.|(?=[,.;!?]|$))))/iu;

// Pure URL extraction for auto-prefetch / fetch_url allowlist. Never strips tools from the catalog;
// skips quoted/code examples and explicit "do not open URL" phrases so host auto-prefetch does not hit them.
export function requestUrls(text = '') {
  const instruction = maskQuotedText(text);
  if (URL_PREFETCH_DENIAL.test(instruction)) return [];
  const explicitRead = /(?:^|[，。；！？\n]\s*)(?:请帮我|帮我|麻烦|请)?\s*(?:打开|访问|读取|浏览)|(?:打开|访问|读取|读一下|总结|概括|浏览|解析|提取|查看|分析)(?:.{0,16})(?:链接|网址|网页|页面|文章)|(?:打开|访问|读取|总结|浏览)[\s，。！？.!?]*$|(?:^|[.!?;\n]\s*)(?:(?:please|can you|could you)\s+)*(?:open|visit|read|fetch|summari[sz]e|browse|extract|analy[sz]e)\b/iu.test(instruction.trim());
  if (isTranslationRequest(text) && !explicitRead) return [];
  return extractTextUrls(explicitRead ? text : instruction);
}

export function isExplicitActionRequest(text = '') {
  const instruction = maskQuotedText(text).trim();
  if (NEGATED_ACTION.test(instruction)) return false;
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
    if (skill.source !== 'built-in') return true;
    const needles = [skill.id, skill.name, ...(skill.triggers || [])];
    return needles.some(value => typeof value === 'string' && value.trim().length >= 2 && query.includes(value.trim().toLowerCase()));
  });
}

export function selectToolContextPolicy() {
  return { mode: 'full', reason: 'authorized-tools-available' };
}

/** Never remove authorized tools via regex; real grants & capabilityScope govern access. */
export function requestAllowsTool() {
  return true;
}
