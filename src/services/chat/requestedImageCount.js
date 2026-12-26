/**
 * The number of pictures written in a message that is already known to ask for some: chosen on screen, or read
 * by the interpretation, which has no field for it. It only reads a number; whether a picture is wanted at all
 * is never decided here.
 */
export function requestedImageCount(text = '') {
  const chinese = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 百: 100 };
  const instruction = String(text).replace(/“[^”]*”|「[^」]*」|"[^"]*"/g, '');
  const quantity = /(\d{1,3}|[一两二三四五六七八九十百]+)\s*(?:张|幅)(?:图|图片|照片)?|\b(\d{1,3})\s+(?:images?|pictures?|photos?|posters?|illustrations?)\b/i;
  let match;
  let hasOutputAction = false;
  for (const clause of instruction.split(/[，。；！？,;!?\n]/)) {
    for (const action of clause.matchAll(/生成|绘制|画|制作|输出|出图|\b(?:generate|draw|create|produce|make)\b/gi)) {
      hasOutputAction = true;
      if (/(?:不要|不用|不必|无需|禁止|别)\s*(?:实际|真的|真正)?\s*$|\b(?:do not|don't|never)\s*(?:actually\s*)?$/iu.test(clause.slice(0,action.index))) continue;
      const tail = clause.slice(action.index + action[0].length);
      const candidate = tail.match(quantity);
      if (candidate && !/(?:参考|参照|基于|引用|使用|用|reference|using|from|based on)\s*[^，。；!?;]{0,12}$/iu.test(tail.slice(0,candidate.index)) && !/^\s*(?:参考|(?:as\s+)?references?)/iu.test(tail.slice(candidate.index+candidate[0].length))) {
        match = candidate; break;
      }
    }
    if (match) break;
  }
  if (!match) {
    for (const clause of instruction.split(/[，。；！？,;!?\n]/)) {
      if (/(?:参考|引用|上传|reference|upload)/iu.test(clause)) continue;
      const candidate = clause.match(quantity);
      if (candidate && /^(?:\s*(?:数量|总共|共|给我|要|count|total)(?:\s*(?:为|是|:|：))?)?\s*$/iu.test(clause.slice(0,candidate.index))) {
        match = candidate; break;
      }
    }
  }
  // Bare quantities remain useful for an explicitly selected image task.
  // Descriptions of supplied references must never become output requests.
  if (!match && !hasOutputAction && !/(?:参考|引用|上传|reference|upload)/iu.test(instruction)) match = instruction.match(quantity);
  const value = match?.[1] || match?.[2];
  let count = Number(value) || 0, digit = 0;
  if (!count && value) for (const char of value) {
    const n = chinese[char];
    if (n >= 10) { count += (digit || 1) * n; digit = 0; } else digit = n || 0;
  }
  return Math.max(1, count + digit);
}
