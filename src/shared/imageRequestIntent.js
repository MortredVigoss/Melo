import { affirmativeImageText, multilingualImageAction } from '../../shared/agent/imageLanguage.js';

// Direct natural-language image requests. Callers mask quotations and reject
// prohibitions / tutorials before using these execution (not capability) gates.
export function requestsPhotoAdjustment(text) {
  return /(?:增加|提高|降低|减少|增强|减弱|调整|调高|调低|加|减)[^，。；!?;\n]{0,10}(?:对比度|饱和度|曝光|亮度|锐度|清晰度)|(?:对比度|饱和度|曝光|亮度)[^，。；!?;\n]{0,10}(?:高|低|强|弱|加|减|多|少|一点)|(?:粉|蓝|红|绿|黄|白|黑|紫)(?:色)?更(?:粉|蓝|红|绿|黄|白|黑|紫)|(?:颜色|色彩).{0,8}(?:鲜艳|饱和|淡|浓)|\b(?:increase|decrease|boost|reduce|adjust)\b.{0,25}\b(?:contrast|saturation|exposure|brightness|sharpness)\b|\b(?:more|less)\s+(?:contrast|saturation)|\b(?:pinker|bluer|redder|brighter|darker)\b/iu.test(text);
}
export function requestsNaturalImage(text) {
  return /^(?:请|帮我|给我|麻烦|你|再|直接|请帮我)*\s*(?:(?:画|绘制)(?:一(?:个|只|张|幅|条|匹)?|个|只|张|幅|图)|(?:生成|制作|做|设计|出|来)\s*(?:一|几|两|三|\d+)?\s*(?:张|个|幅)?\s*(?:图(?:片|像|标)?|海报|封面|插图|插画|壁纸|头像|logo|banner))|^(?:please\s+)?(?:(?:draw|sketch|paint|illustrate)\s+(?:me\s+)?(?:a|an|the)\s+\w+|(?:generate|create|make|design|render)\s+(?:me\s+)?(?:a|an|the|some)?\s*(?:\w+\s+){0,2}(?:images?|pictures?|photos?|posters?|logos?|icons?|illustrations?|wallpapers?|banners?)\b)/iu.test(text);
}
// Used by the server and, if its stream closes before the resolved task
// arrives, by the editor for a warning only. Never construct a retry payload.
export function requestsImageGeneration(instruction, affirmative = instruction) {
  return requestsNaturalImage(affirmative) || requestsReferenceImage(affirmative) ||
    /^(?:请|帮我|给我|麻烦|你|请帮我)*\s*(?:生成|画|绘制|制作|做)[^。！？\n]{0,100}(?:图片|图像|插画|海报|照片|张图|幅图)|^(?:please\s+)?(?:generate|draw|create)\s+(?:an?\s+|\d+\s+)?(?:images?|pictures?|illustrations?|photos?)\b/i.test(
      instruction,
    );
}
export function instructsImageChange(text) {
  return /裁剪|裁切|去除|移除|放在|放到|笑起来|[Pp]一下|弄|处理|合成|拼|融合|合并|组合|变|改|换|[Pp]图|修|美化|加|去|删|调|做成|转成|风格|卡通|动漫|水彩|油画|素描|像素|手绘|吉卜力|老照片|上色|高清|扩图|延展|虚化|模糊|磨皮|瘦|美颜|滤镜|色调|晚霞|日落|夜景|雪景|\b(?:crop|edit|retouch|change|recolor|turn|make|convert|combine|merge|blend|collage|style|cartoon|anime|fix|restore|colou?ri[sz]e|enhance|upscale|blur|add|remove|put|replace|swap)\b/i.test(text);
}
// "参考这张图生成一张海报": a new image made from a reference, not at sentence start.
export function requestsReferenceImage(text) {
  return /(?:参考|按照|照着|仿照|根据|模仿|用)[^。！？\n]{0,20}(?:生成|画|做|制作|设计|出)[^。！？\n]{0,20}(?:图|海报|插画|封面|头像|壁纸|图标|logo)|\b(?:based on|using|like) (?:this|the) (?:image|photo|picture)\b.{0,40}\b(?:generate|create|draw|make)\b/i.test(text);
}
// Several photos are combined only when the wording says so; otherwise each is
// edited on its own. Mirrored by ImageTaskPlan.combinesImages on the phone.
export function combinesImages(text) {
  return /合成|拼接|拼成|拼在|拼到|融合|合并|组合|结合|合到|放到|放进|放在|贴到|换到|参考|照着|按照.{0,8}风格|风格.{0,6}(?:换成|用|参考)|第[一二三四五六七八1-8]张.{0,16}第[一二三四五六七八1-8]张|把.{0,12}(?:和|与|跟).{0,12}(?:合|放|拼|融)|\b(?:combine|merge|composite|blend|collage|montage|put .{0,30} into|place .{0,30} (?:in|on|into)|use the (?:first|second|third)|in the style of)\b/i.test(text);
}

// NOTE: the `\b...\b` wrappers around the English alternation are
// load-bearing. Without them, `photo` inside the group would match
// `photography`, `photographic`, etc., spuriously triggering the carry-
// forward and dragging an old image into an unrelated next turn. This was
// the exact regression Codex flagged when reviewing the 7d-1 extraction —
// the original desktopStore pattern had them; I dropped them by accident
// during the copy and restored them before committing the tests below.
//
// Tightened 2026-04-30 (Codex review round): the previous extension also
// had bare CJK verbs like 改成/换成/去掉/换掉/加上/再改/让X更. Those
// were false-positives in code/text follow-ups — a user who saw an image
// last turn then asked "把这个函数改成 async" would have the image
// carried forward AND the fast-path fire on it. Carry-forward MUST stay
// strict: the trigger has to mention an image OBJECT, not just an edit
// verb. Anything that doesn't unambiguously reference a picture lives
// in IMAGE_EDIT_INTENT_PATTERN instead, where it's only consulted
// alongside an explicit image-object check at the fast-path dispatcher.
//
// Allowed phrasings (every entry below must unambiguously refer to a
// PICTURE — never a CSS file, a Button.jsx component, a Markdown
// document, or a layout viewport):
//
//   English image-object words: image / photo / picture / screenshot
//   Image-only verbs: recolor / retouch / crop (these are simply not
//     used outside of image work — "let's recolor the variable" isn't
//     idiomatic; "let's crop the function" isn't either)
//   Explicit-object English: 'edit the (image|photo|picture|screenshot)',
//     'this/that (image|photo|picture|screenshot)', 'look at the …'
//   Image-leaning brightness adjectives: make it (brighter|darker)
//     (not used in CSS/layout in practice; we WOULD see "make the
//     viewport smaller" or "make it more responsive", which DON'T
//     match because we no longer accept bare make-it-smaller/larger)
//   CJK image-specific verbs: 换背景 / 换色 / 换底色 / 抠图 / 抠掉 /
//     裁切 / 抹掉 / 调亮 / 调暗 / 这张图.* / 那张图.* (rarely used
//     outside image work)
//
// Removed in earlier rounds (now lives in IMAGE_EDIT_INTENT_PATTERN
// only — too ambiguous for carry-forward):
//   CJK: 改成 / 换成 / 换一下 / 换个色 / 换个背景 / 换个 / 去掉 /
//        换掉 / 加上 / 加个 / 再改 / 让.{0,5}更 / 让.{0,5}变
//
// Removed in THIS round (Codex review round 6, 2026-04-30) — would
// false-positive on CSS / UI / layout follow-ups when the previous
// turn happened to have an image (e.g. user shared a screenshot then
// asked about CSS):
//   English: 'change the (color|background|font|style)' — common in
//     CSS / theming / component questions
//   English: 'make it (smaller|larger|more|less)' — common in
//     viewport / layout / sizing questions
//
// The dropped English phrases are still valid edit-intent signals,
// just not by themselves enough to drag an image into the next turn.
// Users who want fast-path on those need to add an explicit image
// word ('change the background of this photo' still fires because of
// 'this photo').
export const IMAGE_FOLLOW_UP_PATTERN = /(?:\b(?:image|photo|picture|screenshot|screen shot|zoom in|look at (?:the )?(?:image|photo|picture|screenshot)|what(?:'s| is)? in(?:side)? (?:the )?(?:image|photo|picture|screenshot)|this (?:image|photo|picture|screenshot)|that (?:image|photo|picture|screenshot)|what about this (?:image|photo|picture|screenshot)|what about that (?:image|photo|picture|screenshot)|recolor(?:ed|ing)?|retouch(?:ed|ing)?|crop(?:ped|ping)?|edit (?:the |this |that )?(?:image|photo|picture|screenshot)|make it (?:brighter|darker))\b|图片|照片|截图|看图|图里|这张图|那张图|放大|看清|再看一下|里面有什么|里面写了什么|图里有什么|图里写了什么|上面写了什么|换背景|换色|换底色|抠图|抠掉|裁切|抹掉|调亮|调暗|这张图改|那张图改|这张图换|那张图换|这张图加|这张图去掉)/iu;

// Image-edit intent detector. Used by chatExecutionRunner's fast-path to
// short-circuit the agent loop when (Codex auth + has input image +
// edit intent + workspace) all hold. Permissive on purpose: the AND with
// hasInputImage upstream is what protects against false positives, so
// generic edit verbs ("modify the colors", "swap with X") are fair game
// here — they would NOT have triggered carry-forward (different gate),
// but with an image already present they are clearly edit asks.
export const IMAGE_EDIT_INTENT_PATTERN = /(?:\b(?:edit(?:ed|ing|s)?|change(?:d|s|ing)?|modify|modified|modifies|modifying|replace(?:d|s|ing)?|swap(?:ped|s|ping)?|recolor(?:ed|ing|s)?|retouch(?:ed|ing|es)?|crop(?:ped|s|ping)?|redraw(?:n|s|ing)?|redrew|remove (?:the |this |that )?|add (?:a |the )?|put (?:a |the |some )|make it|turn it into|paint over)\b|改成|改一下|再改|换成|换色|换背景|换一下|换个色|换个|去掉|加上|加个|抠图|抠掉|裁切|裁掉|抹掉|调亮|调暗|调一下|修改|编辑|变成|弄成|做成|搞成|涂掉|擦掉|删掉|换掉|改掉|让.{0,5}更|让.{0,5}变)/iu;

/**
 * Returns true when the given text reads as an image-edit request. Cheap
 * regex check — no LLM call. Designed to be combined upstream with a
 * "does this conversation have an input image?" check via AND, so
 * false positives are bounded to actual image-bearing turns.
 */
export function detectImageEditIntent(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  return IMAGE_EDIT_INTENT_PATTERN.test(text);
}

// Image-generation intent: text-to-image asks ("draw a cat" / "画一只猫" /
// "generate a logo"). Unlike IMAGE_EDIT_INTENT_PATTERN this is the
// "create from nothing" case — no existing image required.
//
// Phase 4 Codex tool-routing fix (2026-05-04): the inline image_generation
// tool used to be unconditionally added to every Codex chat that had a
// workspace path (design intent 2026-04-29). In practice this leaked
// across boundaries — when the agent loop had a tool-call failure
// (e.g. fetch_url against a Xiaohongshu/Douyin link blocked by anti-bot)
// the model would pick image_generation as a fallback because (a) it
// was in the tool list and (b) the share-link thumbnail satisfied the
// model's "looks like an image task" intuition. Result: user pastes a
// link expecting a summary, gets a fabricated image instead. The fix
// is to gate image_generation on actual image intent, so a non-image
// turn cannot accidentally route into it. See buildCodexResponsesTools.
//
// Conservative regex: anchored on explicit verbs (generate / draw /
// create / make / paint / render / design) immediately followed by an
// image-specific noun. CJK side keeps "画", "生成图/图片/海报", "做图",
// "绘制", "设计.{0,3}(图|海报|封面|logo)". Plain "make me a logo" /
// "design a poster" / "出一张图" qualify.
// Two-tier matcher:
//   Tier A — STRONG image verbs (draw / sketch / doodle / paint /
//            illustrate). Fire on "verb + a/an/the X" even without an
//            explicit image-noun. Catches "draw a cat" / "paint a
//            portrait" / "sketch the layout". Rare false positives
//            ("draw the line", "draw blood") are recoverable — having
//            the tool listed does not force the model to call it, and
//            the cost of one wrong-tool turn is low compared to gating
//            out legitimate "draw X" asks.
//   Tier B — GENERIC verbs (generate / create / make / render /
//            design / build / produce) + an image noun within two
//            modifier words. Never fires on "create a function" /
//            "generate the report" / "make the request faster".
// CJK side splits the same way: 画 / 绘制 fire on the verb-stem;
// 生成 / 做 / 设计 require a CJK image noun ("图", "海报", "logo",
// "图标", …) with optional whitespace between counter and noun
// ("做一个 logo" — latin word delimited by space).
export const IMAGE_GEN_INTENT_PATTERN = new RegExp(
  // Tier A — English strong verbs (image noun optional).
  '\\b(?:draw|sketch|doodle|paint|illustrate)\\s+(?:me\\s+)?(?:a|an|the|some|new|another|this|that)\\s+\\w+\\b' +
  '|' +
  // Tier B — English generic verbs + image noun within 2 modifier words.
  '\\b(?:generate|create|make|render|design|build|produce)\\s+(?:me\\s+)?(?:a|an|the|some|new|another)?\\s*(?:\\w+\\s+){0,2}' +
  '(?:image|picture|photo|illustration|drawing|art(?:work)?|painting|portrait|logo|icon|poster|sketch|render(?:ing)?|gif|meme|wallpaper|banner|diagram|infographic|chart)\\b' +
  '|' +
  // CJK strong verbs.
  '画(?:一(?:个|张|幅|只|条|匹)?|个|张|幅)|画图|帮我画|画.{0,5}(?:图|画)' +
  '|绘制(?:一)?(?:张|个|幅)?(?:图|图片|海报)?' +
  '|' +
  // CJK generic verbs + image noun.
  '生成(?:一(?:张|个|幅))?\\s*(?:图片|图|照片|海报|插图|插画|图标|logo)' +
  '|做(?:一)?(?:张|个|幅)?\\s*(?:图|图片|海报|logo|插图|插画|图标)' +
  '|设计(?:一)?(?:张|个|幅)?\\s*(?:图|海报|封面|logo|图标|banner|插图)' +
  '|出.{0,3}图|出一张|来一张图|来.{0,3}图',
  'iu',
);

/**
 * Top-level image-intent detector used to gate the always-on inline
 * image_generation tool (src/openai.js buildCodexResponsesTools).
 * Image_generation belongs in the tool list when ANY of:
 *   • text reads as image generation ("draw a cat", "画一张")
 *   • text reads as image edit AND there is an input image
 *   • text reads as image follow-up (look at / discuss the photo) AND
 *     there is an input image
 *
 * Without an input image, edit/follow-up patterns are NOT enough — they
 * could trigger on CSS / theming / "change the background" copy that
 * has nothing to do with images. The hasInputImage AND-gate matches the
 * pre-existing fast-path logic in chatExecutionRunner.
 */
export function detectImageIntent(text, { hasInputImage = false, generationOnly = false } = {}) {
  if (typeof text !== 'string' || !text.trim()) return false;
  const action = multilingualImageAction(text, hasInputImage);
  // A vision follow-up can use the picture without authorizing generation.
  if (action === 'analyze' && generationOnly) return false;
  if (action === 'edit' || action === 'generate') return true;
  if (IMAGE_GEN_INTENT_PATTERN.test(text)) return true;
  if (!hasInputImage) return false;
  if (IMAGE_EDIT_INTENT_PATTERN.test(text)) return true;
  if (IMAGE_FOLLOW_UP_PATTERN.test(text)) return true;
  return false;
}

// Only a risk hint for an interrupted stream. Never use this to construct
// a task or authorize an operation. Until the server reports its choice,
// include both direct image work and the hosted provider's image tools.
export function possibleImageExecution(text, hasInputImage = false) {
  const action = multilingualImageAction(text, hasInputImage);
  if (action === 'analyze') return false;
  // The server may resolve an earlier image after the request leaves
  // the client. Count explicit references and multilingual edits even
  // without a fresh upload. Never put the inferred action in the payload.
  const affirmative = affirmativeImageText(text);
  const possibleInput = hasInputImage || IMAGE_FOLLOW_UP_PATTERN.test(affirmative);
  return detectImageIntent(text, { hasInputImage: possibleInput, generationOnly: true }) ||
    multilingualImageAction(text, true) === 'edit' ||
    requestsImageGeneration(text, affirmative) || requestsPhotoAdjustment(affirmative) ||
    (hasInputImage && instructsImageChange(affirmative));
}
