import { maskQuotations } from './quotedText.js';

// These decisions apply to automatic execution only. The editing prompt
// retains the original text, including quotations and local constraints.
const CORRECTION = /[?？]\s*(?:(?:请|现在|麻烦|帮我|重新|再)+(?:把|将|换|改|调|修|画|做|生成)|(?:please\s+)?(?:change|replace|edit|restore|crop|redo|draw)\b)/iu;
export function affirmativeImageText(text) {
  const instruction = maskQuotations(text);
  const correction = instruction.search(CORRECTION);
  return (correction < 0 ? instruction : instruction.slice(correction + 1)).split(/[，。；！？,;!?\n]/u)
    .filter(clause => !/(?:不要|不用|不必|无需|禁止|(?<![分识区特])别)|\b(?:do not|don['’]t|never)\b/iu.test(clause))
    .join('，').trim();
}

// A drawing verb may operate on a document, a table, or code. Such work
// does not authorize paid image production. Keep a visual subject separate
// from the requested output medium, including when a prior image exists.
const RENDER_REQUEST = /(?:生成|绘制|画|画像|描いて|描画して|그려|그림|이미지|바꿔)|\b(?:draw|paint|doodle|sketch|illustrate|generate|create|render|edit|change|dibuja|pinta|dibújame|píntame|genera|crea|genérame|créame|cambia|edita|elimina|reemplaza|recorta)\b/iu;
const TEXT_OUTPUT = /\b(?:markdown|mermaid|ascii|html|css|svg|latex|javascript|python|json|xml|csv|tsv|xlsx?|docx?|pptx?|excel|spreadsheet|c[oó]digo)\b|(?:表格|单元格|电子表|文档|代码|スプレッドシート|セル|コード|마크다운|스프레드시트|셀을|코드)|(?:markdown|ascii|svg|html|css|python)(?:で|으로|格式|表格|代码)|(?:en|como|as|in)\s+(?:plain\s+)?(?:text|texto)\b/iu;
const DOCUMENT_OBJECT = /\b(?:cells?|celdas?|columnas?|rows?|filas?|encabezados?|hojas? de c[aá]lculo|p[aá]rrafos?|diapositivas?|documents?|documentos?|slides?|paragraphs?|workbooks?)\b|\b(?:dibuja|pinta|dibújame|píntame|draw|paint|sketch)\s+(?:(?:un|una|unas|la|las|a|an|the)\s+)?(?:tabla|table)s?\b/iu;
const VISUAL_OBJECT = /\b(?:images?|pictures?|posters?|photos?|illustrations?|imagen|im[aá]genes|fotos?|ilustraci[oó]n(?:es)?|p[oó]ster(?:es)?)\s+(?:de|del|of|about|showing|depicting|sobre)\s/iu;
function nonImageDeliverable(value) {
  if (!RENDER_REQUEST.test(value)) return false;
  if (TEXT_OUTPUT.test(value)) return true;
  // A table or a cell may itself be the subject of an explicit image.
  const operand = value.split(VISUAL_OBJECT, 1)[0];
  return DOCUMENT_OBJECT.test(operand);
}

export function imageDiscussion(text) {
  const instruction = maskQuotations(text).trim();
  if (!instruction) return false;
  if (nonImageDeliverable(instruction)) return true;
  const affirmative = affirmativeImageText(instruction);
  // A second sentence can give the actual correction after a question.
  if (CORRECTION.test(instruction)) return false;
  // A question about how or why an edit happened is independent of the
  // editable object it mentions. A polite "can you ...?" is still a request.
  return /^(?:请问|想问一下|请告诉我|告诉我)?\s*(?:你(?:刚才|之前)?|这张图)?(?:为啥|为什么|怎么会|怎么把|怎么才能|如何)|^(?:修图|换背景|改图|图片编辑)教程|(?:提示词|prompt)\s*(?:该|要|应该)?(?:怎么|如何)(?:写|说)|\b(?:why (?:did|do|was|is|have)|how (?:to|do I|can I|did you|would I)|what prompt (?:should|can|do|would))\b/iu.test(affirmative) ||
    /(?:^|[，。；,;])\s*(?:只|仅)(?:需要|要)?(?:说|讲|解释|描述|告诉我|提供思路)(?:一下|下)?(?:怎么|如何|思路|步骤|方案|原因)|\b(?:just|only) (?:explain|describe|tell me how)\b/iu.test(instruction);
}

// Classify a question before looking for edit keywords. The object of
// "was this edited?" can itself be an edit, a style, or an adjustment.
// A courtesy prefix is not evidence of an action on the image.
function asksForImageAnalysis(value) {
  const text = affirmativeImageText(value);
  // An explicit creation command may describe the subject of a poster.
  if (/^(?:请|帮我|给我|麻烦|你|再|直接)*\s*(?:生成|绘制|画|设计|制作)(?:一|两|几|三|\d+)?(?:张|幅|个)?[^，。！？]{0,64}(?:照片|图像|图片|海报|插画)|^(?:please\s+)?(?:generate|create|draw)\s+(?:an?\s+)?(?:image|poster|picture|illustration)\b/iu.test(text)) return false;
  const information = /说明|认一下|怎么样|哪种|谁|这是|那是|(?<![这那])几(?:个|张|只|种)|描述|识别|辨认|分析|解释|介绍|翻译|提取|读取|读出|读一下|列出|看看|看一下|看下|总结|评价|点评|检查|告诉我|文字转写|转录|抄出|判断|鉴定|辨别|确认是否|说一下|说说|建议|意见|教程|方法|原理|步骤|是否|是不是|有没有|怎么|怎样|如何|为什么|什么|哪些|多少|请问|过吗|过么|过[?？]|\b(?:ocr|describe|explain|analy[sz]e|identify|translate|summari[sz]e|read|extract|transcribe|review|advice|suggestions?|whether|tell me|how|why|what|which)\b/iu;
  const followUp = /(?:然后|并且|接着|再|and then)\s*(?:(?:把|将).{0,16})?(?:编辑|修改|换成|生成|画|裁剪|edit|generate|crop)/iu;
  if (information.test(text) && !followUp.test(text)) return true;
  if (!/[?？]\s*$|[吗么]\s*[。！]?\s*$/u.test(value)) return false;
  // Only an affirmative request with a concrete transformation can
  // override the question form. An edit word alone isn't enough.
  const request = /^(?:(?:可不可以|可以|能否|能不能|能)?(?:请你?|帮我|麻烦你?|给我)|(?:can|could|would) you\b|please\b)/iu;
  const transform = /裁剪|裁切|抠图|编辑|修改|修复|修图|改(?:成|为|回|一下)|换(?!了|过)|调整|调[亮暗高低]|提高|降低|增加|增强|减少|去掉|去除|移除|删除|合成|拼接|加上|生成|绘制|美化|虚化|\b(?:crop|edit|replace|retouch|change|remove|recolou?r|increase|decrease|adjust|brighten|darken|generate|draw)\b/iu;
  return !request.test(text) || !transform.test(text);
}

// Once non-visual deliverables are excluded, a drawing command can name
// any subject. A general creation verb needs an explicit image object.
function spanishDrawingRequest(value) {
  const command = value.replace(/^¡?\s*(?:por favor[\s,]+)?/iu, '');
  if (/[?¿]/u.test(command)) return false;
  if (/^(?:dibuja|pinta|dibújame|píntame)\s+\p{L}/iu.test(command)) return true;
  return /^(?:genera|crea|genérame|créame)\s+(?:(?:un|una|unos|unas|el|la|los|las|\d+)\s+)?(?:imagen|im[aá]genes|fotos?|ilustraci[oó]n(?:es)?|p[oó]ster(?:es)?)\b/iu.test(command);
}

// Additive intent recognition for supported interface languages. Explicit UI
// actions remain authoritative; discussion/negation never authorizes an edit.
export function multilingualImageAction(text, hasInputImage = false) {
  const value = maskQuotations(text || '').replace(/«[^»]*»/gu,' ').trim();
  if (nonImageDeliverable(value) || (hasInputImage && asksForImageAnalysis(value))) return 'analyze';
  if (/(?:しないで|しない|禁止|やめて|하지\s*마|하지\s*않|금지)|\b(?:no|nunca|sin)\b|(?:方法|やり方|チュートリアル|하는\s*법|방법|튜토리얼)|\b(?:cómo|como|tutorial|código|prompt)\b/iu.test(value)) return null;
  if (hasInputImage && /(?:背景|写真|画像).{0,18}(?:変えて|変更して|消して|削除して|明るくして|編集して)|(?:배경|사진|이미지).{0,18}(?:바꿔|변경해|지워|삭제해|밝게|편집해)|\b(?:cambia|cambiar|edita|editar|elimina|eliminar|reemplaza|recorta)\b.{0,35}\b(?:fondo|foto|imagen|color)\b/iu.test(value)) return 'edit';
  if (/(?:描いて|描画して)|(?:画像|写真|イラスト|ポスター).{0,18}(?:生成して|作って)|(?:그려\s*줘|그려주세요)|(?:이미지|사진|그림|포스터).{0,18}(?:생성해|만들어)/iu.test(value) || spanishDrawingRequest(value)) return 'generate';
  return null;
}
