import { maskedInstruction } from './retrieval/instructionText.js';

// These decisions apply to automatic execution only. The editing prompt
// retains the original text, including quotations and local constraints.
const CORRECTION = /[?？]\s*(?:(?:请|现在|麻烦|帮我|重新|再)+(?:把|将|换|改|调|修|画|做|生成)|(?:please\s+)?(?:change|replace|edit|restore|crop|redo|draw)\b)/iu;
export function affirmativeImageText(text) {
  const instruction = maskedInstruction(text);
  const correction = instruction.search(CORRECTION);
  return (correction < 0 ? instruction : instruction.slice(correction + 1)).split(/[，。；！？,;!?\n]/u)
    .filter(clause => !/(?:不要|不用|不必|无需|禁止|(?<![分识区特])别)|\b(?:do not|don['’]t|never)\b/iu.test(clause))
    .join('，').trim();
}

export function imageDiscussion(text) {
  const instruction = maskedInstruction(text).trim();
  if (!instruction) return false;
  const affirmative = affirmativeImageText(instruction);
  // A second sentence can give the actual correction after a question.
  if (CORRECTION.test(instruction)) return false;
  // A question about how or why an edit happened is independent of the
  // editable object it mentions. A polite "can you ...?" is still a request.
  return /^(?:请问|想问一下|请告诉我|告诉我)?\s*(?:你(?:刚才|之前)?|这张图)?(?:为啥|为什么|怎么会|怎么把|怎么才能|如何)|^(?:修图|换背景|改图|图片编辑)教程|(?:提示词|prompt)\s*(?:该|要|应该)?(?:怎么|如何)(?:写|说)|\b(?:why (?:did|do|was|is|have)|how (?:to|do I|can I|did you|would I)|what prompt (?:should|can|do|would))\b/iu.test(affirmative) ||
    /(?:^|[，。；,;])\s*(?:只|仅)(?:需要|要)?(?:说|讲|解释|描述|告诉我|提供思路)(?:一下|下)?(?:怎么|如何|思路|步骤|方案|原因)|\b(?:just|only) (?:explain|describe|tell me how)\b/iu.test(instruction);
}

// Additive intent recognition for supported interface languages. Explicit UI
// actions remain authoritative; discussion/negation never authorizes an edit.
export function multilingualImageAction(text, hasInputImage = false) {
  const value = String(text || '').replace(/```[\s\S]*?```|“[^”]*”|「[^」]*」|"[^"]*"/g, '').trim();
  if (/(?:しないで|しない|禁止|やめて|하지\s*마|하지\s*않|금지)|\b(?:no|nunca|sin)\b|(?:方法|やり方|チュートリアル|하는\s*법|방법|튜토리얼)|\b(?:cómo|como|tutorial|código|prompt)\b/iu.test(value)) return null;
  if (hasInputImage && /(?:背景|写真|画像).{0,18}(?:変えて|変更して|消して|削除して|明るくして|編集して)|(?:배경|사진|이미지).{0,18}(?:바꿔|변경해|지워|삭제해|밝게|편집해)|\b(?:cambia|cambiar|edita|editar|elimina|eliminar|reemplaza|recorta)\b.{0,35}\b(?:fondo|foto|imagen|color)\b/iu.test(value)) return 'edit';
  if (/(?:描いて|描画して)|(?:画像|写真|イラスト|ポスター).{0,18}(?:生成して|作って)|(?:그려\s*줘|그려주세요)|(?:이미지|사진|그림|포스터).{0,18}(?:생성해|만들어)|\b(?:dibuja|dibuja[r]?|genera|crea|pinta)\b.{0,40}\b(?:imagen|foto|ilustración|póster|gato|perro|paisaje)\b/iu.test(value)) return 'generate';
  return null;
}
