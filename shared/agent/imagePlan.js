import { imageObjectEN, imageObjectZH, imageReferenceScope, imageSelection } from './imageSelection.js';
import { maskQuotations, normalizeDenials, coordinatedActions } from './quotedText.js';
// A negated image action can constrain a smaller edit without cancelling it.
// Keep the subject and the denied suffix separate, even without a comma.
function visualClauses(masked) {
  const denied = [], positive = [];
  const normalized = normalizeDenials(masked)
    .replace(/不(?=截图|截屏|合并|拼接|生图|出图)/gu, '禁止');
  for (const clause of normalized.split(/[，。；！？,;!?\n]|\.(?=\s|$)/u)) {
    const [start, ...rest] = clause.split('禁止');
    if (start.trim()) positive.push(start.trim());
    for (const action of rest) if (action.trim()) denied.push(action.trim());
  }
  return { affirmative: positive.join('，'), denied };
}

const COMBINE = /合成|拼接|拼成|拼在|拼到|融合|合并|组合|结合|合到|放到|放进|放在|贴到|换到|参考|照着|按照.{0,8}风格|风格.{0,6}(?:换成|用|参考)|把.{0,12}(?:和|与|跟).{0,12}(?:合|放|拼|融)|\b(?:combine|merge|composite|blend|collage|montage|put .{0,30} into|place .{0,30} (?:in|on|into)|in the style of)\b/i;
// Output intent wins over per-subject placement. Keep weaker reference
// cues (style, position) out of this rule: separate edits can share a style.
const COMPOSITE = /合成|合并|合为|拼接|拼成|拼在一起|组合成|融合成|同一(?:张|幅|个画面)|\b(?:combine|merge|collage|montage|composite|blend)\b/iu;
const SINGLE_OUTPUT = /(?:输出|生成|制作|做成|拼出|合成|交付)\s*(?:一|1)\s*(?:张|幅|个成品)|(?:只|仅|总共|一共|最终|最后)(?:需|需要|要)?(?:输出|生成|出|制作|给我|保留|交付)?\s*(?:一|1)\s*(?:张|幅|份|个成品)|(?:合成|合并成?|拼成|拼接成|放在|放进|排在|排列在|组合成|整合成|组成|融入|放到|拼到|排到)\s*(?:同一|一|1)\s*(?:张|幅|个画面)|\b(?:into|in|on|of|create|output|make|produce|generate|return|deliver|render)\s+(?:only\s+)?(?:one(?:\s+single)?|a single|1)\s+(?:(?:final|output|combined|composite)\s+)*(?:photo|picture|image|frame|poster|collage|canvas|result)\b/iu;
const PER_INPUT_COUNT = /(?:每一?[幅张份](?:照片|图片|合照|原图|图)?|各自|各)\s*(?:都|只|仅)?(?:单独|分别)?(?:输出|生成|制作|出|给|保留)?\s*(?:一|1)[张幅份]/u;
const PER_INPUT = new RegExp(PER_INPUT_COUNT.source + String.raw`|\b(?:for each|per (?:input|image|photo)|each (?:as|into))\b`, 'iu');
const QUANTITY = new RegExp(String.raw`(\d{1,3}|[一两二三四五六七八九十百]{1,8})\s*(?:张|幅)(?:图|照片)?|\b(\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten)\s+${imageObjectEN}\b`, 'i');
// Scope each number independently. An input selection limits which originals
// may leave the device, even for a single combined output. A total limits
// output jobs regardless of grouping. Neither grants a larger batch.
const QUANTITIES = new RegExp(QUANTITY.source, 'giu');
const SELECTION = /(?:只|仅|限于|最多|至多)\s*(?:要|需(?:要)?)?(?:分别|逐张|单独)?(?:用|使用|选取|选|处理|修改|编辑|调整|调亮|上传|发送|读取|分析|提取|合并|合成|参考)\s*(?:其中的?|这|那)?(?:前|后|最后)?\s*$|(?:其中的?|前|(?<!最)后)\s*$|\b(?:only\s+(?:edit|use|select|process|send|upload)(?:\s+the)?|first|last)\s*$/iu;
const TOTAL_LIMIT = /(?:只|仅|最多|至多|限定|总共|总计|一共|上限|总量|总数|最终|最后)\s*(?:只|仅)?(?:需(?:要)?|要|想要)?(?:生成|输出|绘制|导出|交付|制作|保留|给我|给|做|出)?\s*(?:为|是|[:：])?\s*$|\b(?:at most|no more than|in total|only|limit(?:ed)? to)\s*$/iu;
function quantityLimits(affirmative) {
  let inputs = Infinity, outputs = Infinity;
  for (const clause of affirmative.split('，')) {
    const span = clause.replace(PER_INPUT_COUNT,' ');
    for (const match of span.matchAll(QUANTITIES)) {
      const before = span.slice(Math.max(0,match.index - 72),match.index);
      const after = span.slice(match.index + match[0].length);
      if (SELECTION.test(before)) inputs = Math.min(inputs,quantityValue(match));
      else if (TOTAL_LIMIT.test(before) && !/^\s*(?:参考|references?\b)/iu.test(after))
        outputs = Math.min(outputs,quantityValue(match));
    }
  }
  return {inputs,outputs};
}
const CHINESE_DIGITS = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 百: 100 };
const ENGLISH_DIGITS = ['one','two','three','four','five','six','seven','eight','nine','ten'];
function quantityValue(match) {
  const value = match[1] || match[2];
  const numeric = Number(value) || (ENGLISH_DIGITS.indexOf(value.toLowerCase()) + 1);
  if (numeric) return numeric;
  let count = 0, digit = 0;
  for (const char of value) {
    const n = CHINESE_DIGITS[char];
    if (n >= 10) { count += (digit || 1) * n; digit = 0; } else digit = n || 0;
  }
  return Math.max(1, count + digit);
}

function outputCountFor(affirmative, ceiling) {
  const clauses = affirmative.split('，').map(clause => clause.replace(PER_INPUT_COUNT, ' '));
  for (const clause of clauses) {
    if (PER_INPUT.test(clause)) continue;
    // Multiple totals may disagree. Never bill above the smallest explicit
    // limit, even if the earlier figure names the images being processed.
    for (const tail of clause.split(/生成|绘制|画|制作|输出|出图|交付|导出|(?:只|仅|最多)(?:要|出|做)|\b(?:generate|draw|create|produce|make|output|deliver|return)\b/i).slice(1)) {
      const candidate = tail.match(QUANTITY);
      if (candidate && !/(?:参考|参照|基于|引用|使用|用|reference|using|from|based on)\s*[^，。；!?;]{0,12}$/iu.test(tail.slice(0,candidate.index)) && !/^\s*(?:参考|(?:as\s+)?references?)/iu.test(tail.slice(candidate.index+candidate[0].length))) {
        ceiling = Math.min(ceiling, quantityValue(candidate));
      }
    }
    if (/(?:参考|引用|上传|reference|upload)/iu.test(clause)) continue;
    const candidate = clause.match(QUANTITY);
    if (!candidate) continue;
    const prefix = clause.slice(0,candidate.index).trim();
    if (/^(?:数量|共|给我|要|count|total)(?:\s*(?:为|是|:|：))?$/iu.test(prefix))
      ceiling = Math.min(ceiling,quantityValue(candidate));
  }
  if (Number.isFinite(ceiling)) return ceiling;
  return null;
}

const SEPARATE = new RegExp(String.raw`逐张|分别|单独|每一?张(?:都|各)|\b(?:separately|individually|one by one|each ${imageObjectEN})\b`, 'iu');
const DECLINE_IMAGE = /^(?:(?:再|继续|直接|实际|真的|真正|立即|现在|actually\b|ever\b)\s*)*(?:生图|出图|生成|绘制|画|修改|编辑|改|换|(?:generate|draw|edit|modify|change|replace|retouch|create)\b)(.*)$/iu;
const WHOLE_IMAGE = new RegExp(String.raw`^(?:了|出来|(?:任何|这|那|原|新的?|更多|剩余的?)?(?:[\d零一二两三四五六七八九十百几多]*[张幅份])?(?:${imageObjectZH}|图))(?:了|出来)?$|^(?:(?:an?|any|the|this|that|more|new|\d+)\s+)*${imageObjectEN}(?:\s+at all)?$`, 'iu');
function declinedImage(action) {
  const match = DECLINE_IMAGE.exec(action);
  if (!match) return false;
  // A bare refusal or the image itself is different from "don't edit the face".
  const object = match[1].trim();
  const count = object.match(QUANTITY);
  return !object || WHOLE_IMAGE.test(object) || (count?.index === 0 && count[0] === object);
}

// Interpret a positive control verb separately from the action it governs.
// visualClauses already masked quotations and isolated negated clauses.
// Bare stop orders pause the pending plan, but a different explicit object
// (music, a download, search…) never implies withdrawal of image authority.
const STOP = /^(?:(?:请|麻烦|帮我|先|马上|立即|现在|暂时|你|再|立刻)|(?:please|now|immediately|just|could you|can you|por favor)\b|\s)*(?:停止|暂停|中止|终止|取消|停下|停一停|停一下|停|(?:stop|pause|suspend|cancel|halt|abort|para|detén|pausa|cancela)\b)\s*(.*)$/iu;
const VISUAL_TARGET = new RegExp(String.raw`^(?:生图|出图|制图|修图|画图|${imageObjectZH}|图(?!表)|请求|任务|操作|工作|(?:${imageObjectEN}|generation|edits?|renders?|tasks?|requests?|im[aá]genes?|fotos?|generaci[oó]n)\b)`, 'iu');
const MODIFIERS = /^(?:(?:当前|所有|剩余|后续|继续|正在|接下来|其他|全部|该|这个|那些|这|的|一下|以后|再|新|后面|更多|几张|[零一二两三四五六七八九十\d]+张|了|吧)|(?:the|all|any|more|remaining|current|further|new|other|my|these|your|this|pending|additional|upcoming|now|please|immediately|for now|la|las|los|de)\b|\s)+/iu;
const VISUAL_ACTION = /^(?:生成|绘制|画|编辑|修改|处理|渲染|(?:generating|drawing|rendering|editing|creating|painting|retouching|making|generar)\b)/iu;
function stopsImageWork(clause) {
  const control = STOP.exec(clause);
  if (control) {
    const scope = control[1].trim().replace(MODIFIERS,'');
    if (!scope || VISUAL_TARGET.test(scope)) return true;
    const target = scope.replace(VISUAL_ACTION,'').replace(MODIFIERS,'');
    return !target || VISUAL_TARGET.test(target);
  }
  // Head-final instructions specify the affected operation before the verb.
  return /^(?:画像|写真|イラスト)(?:の|を)?(?:生成|作成|編集)(?:を|は)?(?:中止|停止|やめ|キャンセル)(?!しない|ない)|^(?:이미지|사진)\s*(?:생성|편집|제작)(?:을|를)?\s*(?:멈|중지|중단|취소)(?!하지\s*마)/u.test(clause);
}

// Composition is an action on the chosen inputs. A rejected operation
// on a different object (e.g. a property within one picture) cannot grant
// or veto that action. Keep explicit denials separate from output limits.
function deniesComposition(part) {
  const verb = part.match(COMPOSITE);
  if (!verb) return false;
  const object = part.slice(verb.index + verb[0].length).trim();
  return !object || imageReferenceScope(part).referencesImage ||
    /^(?:成|为|在一起|它们|这些|起来|处理|输出|了|[，。；,;!！]|\b(?:them|these|those|into|together|in)\b)/iu.test(object);
}

function groupingPolicy(affirmative, denied, singleOutput, outputCount) {
  const actions = affirmative.replace(/(?:保留|保持|维持|沿用|\b(?:keep|retain|preserve)\b)[^，]{0,60}?(?=，|$|然后|接着|并(?:将|把|合并)|\b(?:then|and)\b)/giu,' ');
  const forbidMerge = denied.some(deniesComposition);
  const placement = /(?:放在|摆放|排在|排列|放进|拼到|布局|\b(?:place|put|arrange|position|lay out)\b)/iu.test(actions);
  const compose = COMPOSITE.test(actions) || (singleOutput && placement);
  const separate = PER_INPUT.test(actions) || SEPARATE.test(actions);
  // A number describes a result, never permission to combine prohibited
  // inputs. Hosts reject incompatible plans before starting a paid job.
  if (forbidMerge) return {grouping:'separate', conflict:compose || singleOutput || outputCount === 1};
  if (compose) return {grouping:'combine',conflict:false};
  if (separate) return {grouping:'separate',conflict:singleOutput || outputCount === 1};
  const grouping = singleOutput || COMBINE.test(actions) ? 'combine' : 'unspecified';
  return {grouping,conflict:false};
}

// Language interpretation is independent from the actual dispatch decision.
// A note may narrow the previous plan, never authorize a replacement job.
export function imageConstraints(text) {
  const masked = maskQuotations(text);
  const {affirmative, denied} = visualClauses(masked);
  const declined = affirmative.split('，').some(stopsImageWork) || denied.some(action => coordinatedActions(action).some(declinedImage)) ||
    /(?:只|仅)(?:需要|要)?(?:分析|看图|描述图片)|\b(?:only|just)\s+analy[sz]e\b|\bno (?:image generation|images?|pictures?)\b/iu.test(masked);
  const single = affirmative.split('，').some(clause => SINGLE_OUTPUT.test(clause) && !PER_INPUT.test(clause));
  const {inputs,outputs} = quantityLimits(affirmative);
  const count = outputCountFor(affirmative,outputs);
  return { ...groupingPolicy(affirmative,denied,single,count), declined, count,
    inputLimit: Number.isFinite(inputs) ? inputs : null,
    selection: imageReferenceScope(text).hasSelection };
}

export function imageAmendment(text, plan = {}) {
  const change = imageConstraints(text);
  if (change.declined) return 'IMAGE_PERMISSION_REVOKED';
  // During preparation the host has not bound the actual job list yet.
  // Recheck all pending notes against the immutable plan before dispatch.
  if (plan === null) return null;
  if (change.conflict || (change.grouping !== 'unspecified' && change.grouping !== plan.grouping)
      || (change.count != null && change.count !== plan.count)
      || (change.inputLimit != null && change.inputLimit !== plan.ids?.length)) return 'IMAGE_PLAN_CHANGED';
  if (change.selection) {
    const selected = imageSelection(text, plan.order ?? plan.ids);
    if (selected.scope !== 'selected' || !plan.ids?.length || selected.ids.length !== plan.ids.length ||
        selected.ids.some((id,i) => id !== plan.ids[i])) return 'IMAGE_PLAN_CHANGED';
  }
  return null;
}
