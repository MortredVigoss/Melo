import { AGENT_LOOP_CONTRACT } from '../loopContract.js';

// Keep UTF-16 offsets so callers can still recover an argument from the
// original user message. Markdown examples and book-title brackets are data.
const QUOTED = new RegExp(AGENT_LOOP_CONTRACT.intent.patterns.quotedText.source +
  '|『[^』\\n]*』|《[^》\\n]*》|^[ \\t]{0,3}>[^\\n]*', 'gmu');
const blank = value => ' '.repeat(value.length);

export function maskedInstruction(value = '') {
  return String(value).replace(QUOTED, blank);
}

// Only a quoted URL which is itself the operand can be read. An instruction
// embedded inside a quotation, code sample or blockquote never qualifies.
const URL_LITERAL = /^[“‘「『《"'\x60](https?:\/\/[^\s<>"'\x60“”‘’「」『』《》]+)[”’」』》"'\x60]$/iu;
const READ_OPERAND = /(?:打开|点开|访问|读(?:取)?|浏览|概括|总结|分析|提取|看|解析|\b(?:open|visit|read|fetch|summari[sz]e|browse|extract|analy[sz]e)\b)[^，,。！？.!?；;\n]{0,24}$/iu;
const READ_AFTER = /^\s*(?:这个|该)?(?:链接|网址|网页|文章)[^，,。！？.!?；;\n]{0,12}(?:打开|访问|读|浏览|总结|分析|查看)/u;
export function withUrlOperands(value = '', masked = maskedInstruction(value)) {
  const raw = String(value);
  if (!/https?:\/\//iu.test(raw)) return masked;
  return raw.replace(QUOTED, (quoted, offset) => {
    const url = URL_LITERAL.exec(quoted)?.[1];
    if (!url) return blank(quoted);
    const end = offset + quoted.length;
    if (!READ_OPERAND.test(masked.slice(Math.max(0,offset-48),offset)) &&
        !READ_AFTER.test(masked.slice(end,end+48))) return blank(quoted);
    return ' ' + url + ' ';
  });
}

// A report of a previous instruction can only be set aside when the same
// message expressly switches to a new network action. A plain retry, or
// two conflicting current instructions, must retain the original restriction.
const REPORTED = /(?:^|[，,。.!！？?；;\n])\s*(?:(?:我|你)?(?:刚才|之前|上次|上一轮)(?:我|你)?(?:说过?|要求过?|提到过?|让我|让你)|(?:earlier|last time) (?:I|you) (?:said|asked))[^，,。.!！？?；;\n]*(?=[，,。.!！？?；;]\s*(?:(?:但|但是)?(?:现在|这次|本次)(?:请|帮我)?(?:联网|上网|搜索)|(?:but )?now (?:please )?(?:search|browse|go online)\b))/giu;
const PREMISE = /(?:如果|假如|若)(?:你)?不(?:能|可以)?(?:联网|上网)(?=[^，,。.!！？?；;\n]{0,20}(?:[，,]?\s*(?:就|则)|的话))|\bif you (?:do not|don['’]t|can['’]t|cannot) (?:browse|go online|search)\b/giu;

export function currentInstruction(masked = '') {
  return masked.replace(REPORTED,blank).replace(PREMISE,blank)
    .replace(/(?:不是|并非|不能)不(?:联网|上网)/gu,blank);
}

// These boundaries are routing hints only. Never split an explicit
// prohibition here and treat its tail as permission to run a tool.
export function instructionSteps(instruction = '') {
  return instruction.split(/[，,。；！？?;\n]|[.!](?=\s|$)|然后|接着|再(?=[查搜])|\b(?:and )?then\b/iu)
    .map(part => part.trim()).filter(Boolean);
}

// Only remove the local operation from routing cues. A later public
// information need, explicit device instruction and all user limits remain.
const CALENDAR_READ = /(?:打开|查看|检查|查询|查(?:一下)?|搜索)(?:我的|本地|今天|明天|下周|本周)?(?:日历|日程)|\b(?:open|search|find in|look up in) (?:my |the )?calendar\b/giu;
// Denying a screen action is never a request to operate that screen.
// Apply only when choosing a route. The policy still checks the whole input.
const DENIED_DEVICE = /(?:(?:不要|不用|不必|无需|禁止|不需要|别)\s*(?:再|去|直接)?\s*(?:打开|启动|进入|操作|点击|滑动)|\b(?:do not|don['’]t|never|without)\s+(?:open|launch|tap|swipe)\b)[^，,。.!！？?；;\n]*/giu;
export function routingActions(instruction = '') {
  return instruction.replace(CALENDAR_READ,blank).replace(DENIED_DEVICE,blank);
}
