import { maskQuotations, normalizeDenials } from './quotedText.js';

// Parse references without knowing how many attachments exist. Bind the
// resulting positions only against the original, ordered identity domain.
// Keep the object class shared by reference detection, position parsing,
// quantity limits and rejection of incomplete selectors. A bare 图 followed
// by a number is a catalog label, distinct from an upload ordinal.
export const imageObjectEN = '(?:image|picture|photo|pic|illustration|poster)s?';
export const imageObjectZH = '(?:图片|图像|照片|相片|原图|合照|配图|插画|海报|画面)';
const selectableZH = '(?:'+imageObjectZH+'|图(?!表))';
const digits = '零一二三四五六七八九';
const ordinals = 'first second third fourth fifth sixth seventh eighth ninth tenth'.split(' ');
const cardinals = 'one two three four five six seven eight nine ten'.split(' ');
const numeral = '(?:\\d+|[零一二两三四五六七八九十]+)';
// Recognize the number category even when no upload position can be
// represented. Unsupported indices must survive tokenization and fail binding.
const largerNumbers = 'eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand';
const cardinal = '(?:\\d+|(?:zero|'+cardinals.join('|')+'|'+largerNumbers+')\\b)';
const ordinal = '(?:'+ordinals.join('|')+'|last|\\d+(?:st|nd|rd|th))';
const range = /(?:[-–—~]|\.{2}|至|到|\b(?:through|to)\b)/iu;
const separator = '(?:[,、](?:\\s*and\\b)?|[&+]|和|与|以及|及|或者?|\\b(?:and|or)\\b|'+range.source+')';
const series = item => item+'(?:\\s*'+separator+'\\s*'+item+')*';
const labeled = '(?:#\\s*)?'+cardinal;
const startsRange = new RegExp('^\\s*'+range.source+'\\s*(?=第|'+selectableZH+'|[0-9])','iu');
const bridge = new RegExp('^\\s*'+range.source+'\\s*$','iu');
const listJoin = new RegExp('^\\s*'+separator+'\\s*$','iu');
// A distributive adverb describes how to process the collection. Strip it
// from ordinal parsing only, preserving offsets and the grouping signal.
const distributive = new RegExp('\\b('+cardinal+')\\s+by\\s+\\1\\b','giu');
function selectionSource(text) {
  return maskQuotations(text).normalize('NFKC').replace(distributive, value=>' '.repeat(value.length));
}
const position = new RegExp([
  '(倒数)?第\\s*('+series('(?:第\\s*)?'+numeral)+')\\s*(?:张|幅|个图片|个图像)',
  selectableZH+'\\s*(?:#|编号[为是]?)?\\s*('+series(numeral)+')',
  '(最后一|末)\\s*(?:张|幅)',
  '\\b'+imageObjectEN+'\\b\\s*(?:(?:numbers?|nos?\\.?)\\s+)?('+series(labeled)+')\\b',
  '\\b('+series(ordinal)+')\\s+(?:'+imageObjectEN+'|ones?)\\b',
  '(编号[为是]?\\s*'+series(numeral)+'|(?<![0-9零一二两三四五六七八九十])'+series(numeral+'(?:\\s*号)?')+'\\s*号)\\s*的?\\s*'+selectableZH,
].join('|'), 'giu');
const bareExclusion = new RegExp('^\\s*[,，]?\\s*(?:(?:except|excluding|other than|but not)\\s+(?:#|'+cardinal+'|'+ordinal+'|[a-z]\\b)|(?:排除|除去|除了|跳过)\\s*'+numeral+')','iu');
const preserveObject = new RegExp('^\\s*(?:'+selectableZH+')?\\s*(?:除外|以外|之外|禁止|保留|保持|维持|不(?:动|变|改|处理|编辑)|unchanged\\b)','iu');
const ambiguous = /或|\b(?:or|except|exclude|excluding|other than)\b/iu;
const unresolved = () => ({scope:'unresolved',ids:[]});
const restrictive = /(?:只|仅|限)|\b(?:only|just|selected|subset)\b/iu;
const unbound = new RegExp(String.raw`(?:这|那|某|哪|几|单独的|选中的?|指定的?|其中的?)\s*(?:一|几)?(?:张|幅|份)|(?:部分|其中之一)(?:图|照)|\b(?:this|that|selected|some|one of|a subset of)\s+(?:the\s+)?(?:${imageObjectEN}|ones?)\b`, 'iu');
const imageNoun = new RegExp(String.raw`${imageObjectZH}|相册|图[中里上内]|(?:上|下|本|附|首|这|那|该)图(?!表)|\b${imageObjectEN}\b`, 'iu');
// 张 and 幅 are classifiers, not identities. A bare ordinal can refer
// back to an image. A classifier introducing another noun cannot do so.
const referenceTail = new RegExp(String.raw`^(?:分别|逐张|各自|单独|一[起并同]|写|添|加|用|附|保留|去掉|移除|这|那|把|将|[零一二两三四五六七八九十\d]+选|$|[,。.!?！？;；、，]|[的也和与或及都再并先请]|[上下内中里外前后](?=$|[\p{P}\s]|面|方)|${selectableZH}|调|裁剪|编辑|修[复改图]|[改换变转设][成为到]|保持|不动|放[大到]|缩小|合并|拼[接成]|分析|描述|说明|识别)`, 'u');
// Properties by themselves do not refer to history. Require a direct
// adjustment with an implicit object, or a visual subject/position above.
const visualOperation = /^(?:(?:请|帮我|麻烦|能否|可以|你|再|继续|把它|将它|帮忙|稍微|更)\s*)*(?:[亮暗](?:一点|一些)|(?:改|换|变|调)(?:成|为)[^，。！？\n]{0,8}(?:色|黑白)|调[亮暗]|(?:(?:提高|增加|降低|调[整高低]|减[小少])(?:一点|一些)?)?(?:对比度|饱和度|曝光|亮度|锐度)(?:[，。！!]|调|[加减少高低]|$)|裁剪|抠图|换背景|滤镜|磨皮|锐化|调色|虚化|修图)|^(?:please\s+)?(?:(?:crop|retouch|brighten|darken)\b|(?:make it )?(?:brighter|darker)\b|(?:adjust|increase|lower|decrease) (?:the )?(?:contrast|saturation|brightness|exposure)\b)/iu;

function imagePosition(match, source) {
  const tail=source.slice(match.index+match[0].length);
  if (match[3] && /^\s*[张幅份]/u.test(tail)) return false;
  if ((match[2] || match[4]) && /[张幅]$/u.test(match[0])) return startsRange.test(tail) || referenceTail.test(tail.trimStart());
  return true;
}

// An explicit but unsupported label is never permission to send every input.
// A count followed by a classifier is a quantity, not a label.
const unparsedLabel = new RegExp(
  '\\b'+imageObjectEN+'\\s*(?:numbers?\\b|nos?\\.|#|zero\\b|[0-9])|'+
  selectableZH+'\\s*(?:#|编号)|编号[^。！？;；\\n]{0,32}的?'+imageObjectZH, 'iu');
const letterLabel = new RegExp('\\b'+imageObjectEN+'\\s+[a-z]\\b','iu');
function hasUnboundReference(source) {
  return unparsedLabel.test(source) || source.split(/[，,。！？!?;；\n]/u).some(clause=>
    restrictive.test(clause) && (unbound.test(clause) || letterLabel.test(clause)));
}

// A numeric bridge must lead to another operand. In English "to" also
// starts an infinitive, and an article before a noun is not a label.
const operand = new RegExp('^(?:#|'+ordinal+'\\b|'+cardinal+'|'+imageObjectEN+'\\b|[a-z]+(?:teenth|tieth)\\b|[a-z]\\b)','iu');
function incompletePosition(suffix) {
  if (/^\.\d/u.test(suffix)) return true;
  const tail=suffix.trimStart();
  if (/^(?:[-–—~\/#&+]|\.\.|(?:or|through)\b|[至到](?:\s*$|[零一二两三四五六七八九十\d#]))/iu.test(tail)) return true;
  const connector=/^(?:to\b|and\b|,)\s*/iu.exec(tail);
  if (!connector) return false;
  const next=tail.slice(connector[0].length);
  if (/^a\s+\p{L}{2}/iu.test(next)) return false;
  return operand.test(next) || (/^to\b/iu.test(tail) && !/^\p{L}{2}/u.test(next));
}

function numberOf(token) {
  const value = token.toLowerCase().replace('两','二');
  if (value === 'last') return -1;
  const index = Math.max(ordinals.indexOf(value),cardinals.indexOf(value));
  if (index >= 0) return index + 1;
  if (/^\d/.test(value)) return Number.parseInt(value,10);
  return value === '十' ? 10 : value.length === 1 ? digits.indexOf(value) : 0;
}

// One list grammar for prefix and suffix forms. Validate bounds before
// expanding inclusive ranges. No caller may keep a partially parsed list.
function bindSeries(expression, kind, fromEnd, size) {
  const atom = new RegExp(kind,'giu');
  const positions = [];
  let end = 0;
  for (const match of expression.matchAll(atom)) {
    const n = numberOf(match[0]);
    if (!Number.isSafeInteger(n) || !n || Math.abs(n)>size) return null;
    const slot = fromEnd || n<0 ? size-Math.abs(n) : n-1;
    if (positions.length && range.test(expression.slice(end,match.index))) {
      if (slot<=positions.at(-1)) return null;
      for (let p=positions.at(-1)+1;p<slot;p++) positions.push(p);
    }
    positions.push(slot);
    end=match.index+match[0].length;
  }
  return positions.length ? positions : null;
}

export function imageReferenceScope(text) {
  const source = selectionSource(text);
  const visualSubject = imageNoun.test(source) || visualOperation.test(source);
  let valid=false, unrelated=false;
  for (const match of source.matchAll(position)) {
    // A pronoun may address current attachments, but does not by itself
    // authorize loading images from an earlier conversation turn.
    if (match[6] && /\bones?$/iu.test(match[0]) && !visualSubject) continue;
    if (imagePosition(match,source)) valid=true;
    else if (match[2] || match[4]) unrelated=true;
  }
  // Resolve demonstratives and absolute ordinals against the same object
  // boundary. A pointer can name history without specifying one exact slot.
  const pointers = /(?:这|那|上|下|之前的|刚才的|原来那)(?:[零一二两三四五六七八九十几\d]+)?[张幅]/gu;
  let pointer=false;
  for (const item of source.matchAll(pointers)) {
    if (referenceTail.test(source.slice(item.index+item[0].length).trimStart())) pointer=true;
    else unrelated=true;
  }
  if (unrelated && !valid && !pointer) return {hasSelection:false,referencesImage:false};
  const hasSelection = valid || hasUnboundReference(source);
  return {hasSelection,referencesImage:hasSelection || pointer || visualSubject};
}

export function mentionsImageSelection(text) {
  return imageReferenceScope(text).hasSelection;
}

// A position is usable only when it identifies exactly one input. The
// return order is the upload order, so references and roles remain stable.
export function imageSelection(text, ids, catalogIDs) {
  if (!Array.isArray(ids)) return unresolved();
  const source = normalizeDenials(selectionSource(text));
  const slots = new Set(), protectedSlots = new Set();
  let previous = 0, catalog, denied = false, lastSlot, lastProtected;
  const candidates = Array.from(source.matchAll(position));
  for (const [i,match] of candidates.entries()) {
    const [raw,fromEnd,zh,label,last,named,en,numbered] = match;
    // Explicitly supplied images are already in scope. A classifier
    // whose object cannot be identified must not turn into a wider set.
    if (!imagePosition(match,source)) {
      if ((zh || last) && !catalogIDs && ids.length>1) return unresolved();
      continue;
    }
    // A stable label names an image in the whole catalog. An ordinal
    // addresses the latest upload. Never resolve a mix against one array.
    const useCatalog = catalogIDs !== undefined && /^图(?!片|像)/u.test(raw);
    if (catalog !== undefined && catalog !== useCatalog) return unresolved();
    catalog = useCatalog;
    const order = catalog ? catalogIDs : ids;
    if (!Array.isArray(order)) return unresolved();
    const rest = source.slice(match.index+raw.length);
    // A partial number, dangling range or unknown list element cannot
    // silently collapse to just the prefix we successfully parsed.
    const joinsNext = i+1<candidates.length && listJoin.test(source.slice(match.index+raw.length,candidates[i+1].index));
    if (!joinsNext && (named || label || numbered) && incompletePosition(rest)) return unresolved();
    if (bareExclusion.test(rest)) return unresolved();
    const before = source.slice(previous,match.index);
    const local = before.split(/[，,。;；!！?？\n]/u).at(-1);
    if ((slots.size && ambiguous.test(before)) || ambiguous.test(raw)) return unresolved();
    const suffix = source.slice(match.index+raw.length,match.index+raw.length+48).split(/[，,。;；!！?？\n]/u,1)[0];
    if (/^\s*(?:或|[零一二两三四五六七八九十\d]+选)/u.test(suffix)) return unresolved();
    // Mentioning a protected original is not an instruction to transmit
    // it. Negation propagates across a coordinated list, not a new clause.
    if (before !== local) denied = false;
    if (/(?:禁止|排除|跳过|略过|不选|保持|保留|(?:^|\s)除|\b(?:leave|except|skip|exclude|not|keep)\b)/iu.test(local)) denied = true;
    const protectedReference = denied || preserveObject.test(suffix);
    const selection = bindSeries(zh || label || named || en || numbered || 'last',
      zh || label || numbered ? numeral : named ? cardinal : ordinal, fromEnd, order.length);
    if (!selection) return unresolved();
    const destination = protectedReference ? protectedSlots : slots;
    if (lastSlot !== undefined && bridge.test(before)) {
      if (lastProtected!==protectedReference || lastSlot>=selection[0]) return unresolved();
      for (let n=lastSlot+1;n<selection[0];n++) destination.add(n);
    }
    for (const slot of selection) destination.add(slot);
    lastSlot=selection.at(-1);
    lastProtected=protectedReference;
    previous = match.index + raw.length;
  }
  if (protectedSlots.size && (!slots.size || [...slots].some(slot=>protectedSlots.has(slot)))) return unresolved();
  if (!slots.size) return ids.length>1 && hasUnboundReference(source) ? unresolved() : {scope:'all',ids:ids.slice()};
  if (hasUnboundReference(source.replace(position,' '))) return unresolved();
  const order = catalog ? catalogIDs : ids;
  if (order.some(id=>typeof id !== 'string' || !id.trim()) || new Set(order).size !== order.length) return unresolved();
  return {scope:'selected',ids:order.filter((_,i)=>slots.has(i)), ...(catalog && {namespace:'catalog'})};
}
