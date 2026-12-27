// Only a quantity in output position is an instruction about the number
// of files. Never search the rest of a description or count source images.
// A screen choice has already taken precedence before this parser is used.
export function outputQuantity(text = '') {
  const chinese = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 百: 100 };
  const instruction = String(text).replace(/“[^”]*”|「[^」]*」|"[^"]*"/g, '');
  const quantity = /^\s*(?:(\d+|[一两二三四五六七八九十百]+)\s*(?:张|幅)|(\d+)\s+(?:images?|pictures?|photos?|posters?|illustrations?)\b)/iu;
  const counts = new Set();
  const action = /生成|绘制|画(?!面)|制作|输出|出图|交付|\b(?:generate|draw|create|produce|make)\b/giu;
  const hasAction = instruction.search(action) !== -1;
  for (const clause of instruction.split(/[，。；！？,;!?\n]/)) {
    const actions = [...clause.matchAll(action)];
    const candidates = actions.map(m => {
      if (/(?:不要|不用|不必|无需|禁止|别)\s*(?:实际|真的|真正)?\s*$|\b(?:do not|don't|never)\s*(?:actually\s*)?$/iu.test(clause.slice(0,m.index))) return '';
      return clause.slice(m.index + m[0].length);
    });
    // An explicit quantity field may qualify a preceding request.
    const field = clause.match(/^\s*(?:数量|总共|共|给我|要|count|total)(?:\s*(?:为|是|:|：))?\s*/iu);
    if (field) candidates.push(clause.slice(field[0].length));
    else if (!hasAction && instruction.trimStart().startsWith(clause.trimStart()) &&
             !/(?:参考|引用|上传|reference|upload)/iu.test(clause)) candidates.push(clause);
    for (const candidate of candidates) {
      const match = candidate.match(quantity);
      if (!match || /^\s*(?:参考|(?:as\s+)?references?)/iu.test(candidate.slice(match[0].length))) continue;
      counts.add(numberOf(match, chinese));
    }
  }
  if (counts.size > 1) throw new Error('图片成品数量不明确，请在图片设置中指定数量。');
  return counts.values().next().value;
}

export const requestedImageCount = text => outputQuantity(text) ?? 1;

function numberOf(match, chinese) {
  const value = match?.[1] || match?.[2];
  let count = Number(value) || 0, digit = 0;
  if (!count && value) for (const char of value) {
    const n = chinese[char];
    if (n >= 10) { count += (digit || 1) * n; digit = 0; } else digit = n || 0;
  }
  return Math.max(1, count + digit);
}
