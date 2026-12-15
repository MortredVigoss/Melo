import { continuedRequest } from './continuation.js';
import { AGENT_LOOP_CONTRACT, contractRegExp } from '../loopContract.js';
import { getRequestNetworkPolicy, lookupInstruction } from './requestPolicy.js';
import { instructionSteps, routingActions } from './instructionText.js';

// Match the requested surface, not a list of products that users may search for.
// Native integrations also recognize their registered platform aliases.
const APP_SEARCH = /(?:在|使用|用|打开)\s*[^。！？\n，,]{0,40}(?:应用|客户端|软件|App\b|平台|小红书|微信|抖音|美团|大众点评|Google Maps|谷歌地图)[^。！？\n]{0,50}(?:搜|找|查|推荐|检索)|\b(?:search|find|look up).{0,50}\b(?:in|on|using)\s+(?:the\s+)?(?:[\w -]{0,40}app|wechat|xiaohongshu|tiktok|google maps)\b/iu;
const EXPLANATION = /(?:为什么|为何).{0,40}(?:没有|没|未|不|调用)|(?:如何|怎么).{0,12}(?:实现|设计)|(?:解释|分析).{0,24}(?:流程|功能|实现)|\b(?:why (?:did|didn't|did not)|how (?:does|would).{0,40}(?:work|implement)|what does .{0,24} mean)\b/iu;
const WRITING = /(?:翻译|润色|改写|编写|写一|写首|虚构|小说|算法|解释|说明|讲讲|介绍|原理)|\b(?:translate|rewrite|proofread|fictional|algorithm|implement|write|explain)\b/iu;
const LOOKUP_ACTION = /^(?:(?:现在|这次|那就|请|帮我|麻烦|先|再|然后|联网|上网|please\b|now\b|first\b)\s*)*(?:搜索|检索|搜一下|查(?!看)|推荐|\b(?:search|look up|find|recommend|google)\b)/iu;
const DISCOVERY = /(?:搜索|检索|搜一下|查找|查询|找一下|深度调研|多来源|交叉核对)|(?:^|[\s，,。.!！？?；;：:]|请|帮我|帮忙|麻烦|顺便|再|去|联网|上网)(?:查(?!看)|搜)|\b(?:search|look up|find|deep research|compare sources|multiple sources)\b/iu;

// Recommendations have an open object. Named places, industries and product
// categories do not participate in this decision.
const RECOMMEND = /(?:有(?:什么|啥|哪些).{0,24}(?:好|值得|适合|推荐|可[以供])|哪(?:家|间|款|个品牌)|附近.{0,20}(?:有|哪|推荐)|有什么推荐|推荐(?:几|一|些|一下)|值得去)|\b(?:(?:where|which)\b.{0,48}\b(?:nearby|near|in)|any good|would you recommend|can you recommend|recommendations? (?:for|near|in)|best .{1,60} (?:near|in|for))\b/iu;
const PRIVATE = /(?:我的|本地|当前|这份|已有)(?:记录|草稿|备忘录|通讯录|文件|笔记|日记|聊天|日程|日历)|\bmy (?:notes?|contacts?|files?|drafts?|diary|calendar|messages?)\b/iu;
const QUESTION = /[?？]|多少|怎样|如何|怎么样|什么|是否|几[点度]|会不会|吗|呢|\b(?:how|what|where|when|which|will|is there|are there)\b/iu;
const NON_LOOKUP_ACTION = /(?:播放|朗读|保存|记[录下]|转发|发送|写入|绘制|生成|设置提醒|建[立个]日程)|\b(?:play|resume|save|record|send|draw|create|remind)\b/iu;
const STATEMENT = /(?:^|[，,。])(?:我|你|他|她|大家|昨天).{0,32}(?:了|过|的|叫|在|说|想|觉得|喜欢|推荐)|\b(?:i|we|they|he|she|was|were|like|liked|love|enjoyed)\b/iu;
const VOLATILE = /天气|气温|几度|下雨|票价|航班|机票|股价|汇率|营业时间|开放时间|多少钱|报价|天気|날씨|\b(?:weather|forecast|flights?|stock prices?|exchange rates?|opening hours|clima|pronóstico)\b/iu;
const ENDS_IN_TOPIC = new RegExp('(?:' + VOLATILE.source + ')[。.!！]?$', 'iu');
const FRESHNESS = /最新|当前|实时|近期|[今明后]天|(?:本|下|这)(?:周|个月|月|季度|年)|오늘|최신|\b(?:today|tomorrow|latest|current|live|actuales|(?:this|next) (?:week|month|year))\b/iu;
const PUBLIC_DATA = /新闻|消息|价格|行情|温度|动态|报道|头条|뉴스|\b(?:news|prices?|scores?|updates?|noticias)\b/iu;

// Nominal queries may omit a verb. A topic embedded in a sentence does
// not have this form. A dated question can concern a previously unseen topic.
function requestsCurrentData(text) {
  const topic = VOLATILE.exec(text);
  const dated = FRESHNESS.test(text);
  if (dated && PUBLIC_DATA.test(text)) return true;
  if (QUESTION.test(text)) {
    return !!topic || (dated && !/(?:[我你他她]|个人|\b(?:i|my|you|your)\b)/iu.test(text));
  }
  if (!topic || text.length > 100) return false;
  const tail = text.slice(topic.index + topic[0].length).trim().replace(/[.。!！]$/u,'');
  return ENDS_IN_TOPIC.test(text) || FRESHNESS.test(tail) || /^(?:预报|预测|情况|查询|趋势|信息|を|の|は|が|알려|예보|\b(?:in|at|near|for|from|to|forecast|en|de)\b)/iu.test(tail);
}

export function hasLookupAction(instruction = '') {
  return instructionSteps(instruction).some(step => LOOKUP_ACTION.test(step) && !EXPLANATION.test(step));
}

export function describesAction(instruction) {
  const steps = instructionSteps(instruction);
  if (steps.some(step => /^(?:(?:现在|这次|重新|再|帮我|请|麻烦|now\b|please\b)\s*)*(?:打开|操作|启动|点击|进入|导航|\b(?:open|launch|tap|navigate)\b)/iu.test(step))) return false;
  return EXPLANATION.test(instruction) || /^(?:(?:请|帮我|麻烦|please\b)\s*)*(?:翻译|解释|说明|改写|介绍|\b(?:translate|explain|describe|rewrite)\b)/iu.test(instruction) ||
    /(?:搜|搜索|查询|查找|检索)(?:过|了)|\b(?:searched|looked up|was searching|already found)\b/iu.test(instruction);
}

export function publicLookupIntent(instruction = '') {
  const action = hasLookupAction(instruction);
  if (!action && describesAction(instruction)) return 'text';
  if (APP_SEARCH.test(instruction)) return 'app';
  if (!action && (WRITING.test(instruction) || NON_LOOKUP_ACTION.test(instruction))) return 'text';
  if (PRIVATE.test(instruction) && !instructionSteps(instruction)
      .flatMap(step => step.split(/(?:和|与|以及|并且|并|再|然后|\band\b)/iu))
      .some(step => !PRIVATE.test(step) && (DISCOVERY.test(step) || requestsCurrentData(step)))) return 'text';
  if (action || DISCOVERY.test(instruction)) return 'lookup';
  if (STATEMENT.test(instruction) && !QUESTION.test(instruction)) return 'text';
  if (RECOMMEND.test(instruction)) return 'recommendation';
  if (requestsCurrentData(instruction)) return 'lookup';
  return null;
}

const REFERENCE = /^(?:那(?:家|个|项|边|里|些|款|间|附近)?|这(?:家|个|项|款|间)|它|他们|第[一二三四五六七八九十百\d]+(?:家|个|项|款|间)|what about\b|how about\b|and (?:the|near)\b|does (?:it|that)\b|that one\b|the \w+ one\b)/iu;
const NEW_TURN = /(?:另一个|新话题|再见|帮我|你[的叫是能会们]|我[的想要是有们]|打开|创建|读取|删除|发送|翻译|总结|写|执行|播放|导航|[。！？!?;；\n]|\b(?:new topic|please|write|open|send|read|create|delete|play|my|you|i)\b)/iu;
const { contextualReply, greeting, shortAck } = AGENT_LOOP_CONTRACT.intent.patterns;
const CONFIRM = contractRegExp(contextualReply);
const ACKNOWLEDGEMENT = contractRegExp(shortAck);
const GREETING = contractRegExp(greeting);
const DECLINED = /(?:不(?:要|想|再|用|需要|是|必|查|搜|找|了|行)|^不(?:$|[，,。！])|先别|算了|取消|停止|作罢|放弃|换个|聊[点聊别天]|闲聊)|\b(?:no|nope|not|stop|never mind|cancel|forget it|no longer)\b/iu;
const QUANTITY = /^\d{1,4}(?:[.,:/-]\d{1,4}){0,2}\s*[\p{L}%]{0,6}[。.!！]?$/u;
// Personal identifiers and arbitrary key/value payloads are never evidence
// of a public follow-up. Apply this before accepting a reference or quantity.
const PRIVATE_DETAIL = /[@:=：]|(?:\d[\s().-]*){7}|密码|口令|密钥|账号|帐号|账户|邮箱|电话|手机号|地址是|住址|验证码|身份证|银行卡|\b(?:password|passcode|secret|token|api key|pin|account|e-?mail|phone number|address)\b/iu;
const CLARIFICATION = /[?？]\s*$|(?:请|需要|还需|可以|能否).{0,16}(?:补充|确认|提供|选择|指定|告诉|说明)|\b(?:please (?:provide|specify|confirm|choose|select)|could you clarify)\b/iu;

export function publicLookupFollowUp(instruction = '') {
  const value = instruction.trim();
  if (!value || value.length > 120 || PRIVATE_DETAIL.test(value) || !REFERENCE.test(value)) return false;
  return !DECLINED.test(value) && !NEW_TURN.test(value.replace(/[?？]$/u,''));
}

function answersLookup(value, reply) {
  const date = /^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/u.test(value);
  if ((!date && PRIVATE_DETAIL.test(value)) || DECLINED.test(value)) return false;
  if (publicLookupFollowUp(value)) return true;
  // A completed response closes the question. A short, unlabelled answer
  // needs an actual clarification prompt; bare user histories only carry
  // structured values or explicit confirmations across turns.
  if (reply !== undefined && !CLARIFICATION.test(reply.trim())) return false;
  if (CONFIRM.test(value)) return true;
  if (ACKNOWLEDGEMENT.test(value) || GREETING.test(value)) return false;
  if (QUANTITY.test(value)) return true;
  return reply !== undefined && value.length <= 64 && /[\p{L}\p{N}]/u.test(value) &&
    !NEW_TURN.test(value) && !QUESTION.test(value) && !STATEMENT.test(value) && !VOLATILE.test(value);
}

function configuredLookup(triggers, instruction, minimumWeight) {
  if (!Array.isArray(triggers)) return false;
  let score = 0;
  for (const entry of triggers) {
    if (!(entry?.pattern instanceof RegExp) && !(typeof entry?.pattern === 'string' && entry.pattern.trim())) continue;
    try {
      const pattern = entry.pattern instanceof RegExp ? new RegExp(entry.pattern) :
        new RegExp(entry.pattern, entry.flags ?? 'iu');
      if (pattern.test(instruction)) {
        // In a shared plan, a saved match is only a hint. The standalone
        // hosted adapter also honors the configured activation threshold.
        if (minimumWeight === undefined) return true;
        score += Number.isFinite(Number(entry.weight)) ? Number(entry.weight) : 1;
      }
    } catch { /* Invalid user patterns do not invalidate the turn. */ }
  }
  return minimumWeight !== undefined && score >= minimumWeight;
}

// Evaluate each turn under its own network policy. A barrier ends the walk;
// an assistant question can admit a constraint but cannot originate a lookup.
export function publicLookupRequest(text = '', messages = [], triggers = [], { minimumWeight } = {}) {
  const retry = continuedRequest(text, messages);
  if (retry) {
    text = retry.instruction;
    messages = retry.messages;
  }
  let value = text;
  let index = messages.length - 1;
  if (messages[index]?.role === 'user' && messages[index].content === text) index--;
  for (let depth = 0; depth <= 8; depth++) {
    const policy = getRequestNetworkPolicy(value);
    if (policy.searchForbidden || policy.localSearch) return false;
    const action = routingActions(lookupInstruction(policy)).trim();
    if (!action) return false;
    const intent = publicLookupIntent(action);
    if (intent === 'app' || intent === 'text') return false;
    if (intent || configuredLookup(triggers, action, minimumWeight)) return true;
    let reply;
    while (index >= 0 && messages[index]?.role !== 'user') {
      const row = messages[index--];
      if (row?.role === 'assistant' && reply === undefined) reply = typeof row.content === 'string' ? row.content : '';
    }
    if (index < 0 || !answersLookup(action, reply)) return false;
    value = messages[index--].content;
    if (typeof value !== 'string') return false;
  }
  return false;
}
