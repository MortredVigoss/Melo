// Finds interface text that the translation catalog cannot reach, by reading the
// literals of a browser module. It knows JavaScript's quoting, not its grammar:
// enough to tell text from code, and which call a literal is an argument of.
const CJK = /[\u4e00-\u9fff]/;
export const HOLE = '\u0001';

/** Every string and template literal: `text` (each `${…}` as HOLE), where it stands and what encloses it. */
export function literals(source) {
  const out = []; let i = 0;
  const calls = []; let templates = 0;
  const before = () => source.slice(Math.max(0, i - 80), i);
  const line = () => source.slice(0, i).split('\n').length;
  const record = (at, more) => out.push({ ...at, calls: calls.filter(Boolean), inTemplate: templates > 0, ...more });
  const regexAllowed = () => { const text = before().replace(/\s+$/, ''); return !text || /[(,=:[!&|?{};+\-*%<>~^]$/.test(text) || /\b(?:return|typeof|case|in|of|do|else|void|throw|new|delete|instanceof)$/.test(text); };
  const string = quote => {
    const at = { before: before(), line: line() }; let text = ''; i++;
    while (i < source.length && source[i] !== quote) { if (source[i] === '\\') { text += source[i + 1] === 'n' ? '\n' : source[i + 1]; i += 2; } else text += source[i++]; }
    i++; record(at, { kind: 'string', text });
  };
  const template = () => {
    const at = { before: before(), line: line() }; let text = ''; i++;
    while (i < source.length && source[i] !== '`') {
      if (source[i] === '\\') { text += source[i] + source[i + 1]; i += 2; }
      else if (source[i] === '$' && source[i + 1] === '{') { i += 2; templates++; code(true); templates--; text += HOLE; }
      else text += source[i++];
    }
    i++; record(at, { kind: 'template', tagged: /\bui\s*$/.test(at.before), text });
  };
  function code(nested) {
    let depth = 1; const open = calls.length;
    while (i < source.length) {
      const c = source[i];
      if (c === '/' && source[i + 1] === '/') { while (i < source.length && source[i] !== '\n') i++; continue; }
      if (c === '/' && source[i + 1] === '*') { i = source.indexOf('*/', i + 2); if (i < 0) i = source.length; else i += 2; continue; }
      if (c === '/' && regexAllowed()) {
        let set = false; i++;
        while (i < source.length && source[i] !== '\n') { const d = source[i]; if (d === '\\') { i += 2; continue; } if (d === '[') set = true; else if (d === ']') set = false; else if (d === '/' && !set) { i++; break; } i++; }
        continue;
      }
      if (c === "'" || c === '"') { string(c); continue; }
      if (c === '`') { template(); continue; }
      if (c === '(') calls.push(/([\w$]+)\s*$/.exec(before())?.[1] || '');
      else if (c === ')' && calls.length > open) calls.pop();
      else if (nested && c === '{') depth++;
      else if (nested && c === '}' && !--depth) { i++; calls.length = open; return; }
      i++;
    }
  }
  code(false);
  return out;
}

/** The text nodes and spoken or hovered attributes of a markup literal, as catalog keys (same split as i18n.js). */
export function markupTexts(text) {
  const keys = [];
  const push = raw => { const core = raw.trim(); let n = 0; if (core) keys.push(core.replaceAll(HOLE, () => `{${n++}}`)); };
  for (const part of text.split(/(<[^>]*>)/g)) {
    if (part.startsWith('<')) { for (const match of part.matchAll(/\s(?:title|aria-label|placeholder|alt)="([^"]*)"/g)) push(match[1]); }
    else push(part);
  }
  return keys;
}
// `<name>` alone in a sentence is a stand-in for what to type, not markup.
const isMarkup = literal => (literal.kind === 'template' && literal.tagged) || /<\/[a-z]|<[a-z]\w*\s[^>]*=|<!--/i.test(literal.text);

// Names that stay the same in every language. Paths, file names, identifiers and
// words in capitals (API, PDF, the small captions of the star map) are recognised by their form instead.
const NAMES = new Set(['Melo', 'melo', 'Agent', 'Key', 'Bearer', 'token', 'Token', 'Bot', 'Discord', 'Telegram', 'Edge', 'OpenAI', 'ChatGPT', 'Codex', 'OAuth', 'Anthropic', 'Claude', 'MiniMax', 'Brave', 'Docker', 'iPhone', 'macOS',
  'Whisper', 'Group', 'Search', 'Chat', 'Completions', 'Responses', 'Messages', 'MiB', 'User', 'or', 'main', 'planner', 'plans', 'references', 'embedding', 'markdown', 'note', 'devicectl', 'AXe', 'Aria', 'Jenny', 'Guy', 'Sonia', 'en', 'US', 'GB']);
export function englishWords(text) {
  return text.replace(/\{\d+\}/g, ' ').replace(/&#?\w+;/g, ' ').split(/\s+/)
    .filter(word => !/[\w)\]][._/\\:@=-]+[\w([{]|^[./~]|\d/.test(word))
    .flatMap(word => word.match(/[A-Za-z]{2,}/g) || [])
    .filter(word => !/^[A-Z]+$/.test(word) && !NAMES.has(word));
}

// Places that put a literal straight in front of the person.
const SHOWN = /(?:\btext\s*:|\.(?:textContent|title|placeholder|ariaLabel)\s*=|\bnew Error\(|\bsetAttribute\(\s*'(?:title|aria-label|placeholder|alt)'\s*,)\s*(?:[^'"`;\n]{0,60}(?:\?|:|\|\|)\s*)?$/;
const CHOSEN = /(?:\?|:|\|\||\?\?|\$\{)\s*$/;

// These translate what they are given, or write to the developer console.
const HANDLED = new Set(['t', 'localized', 'channelState', 'warn']);

/** Text in `source` that would show in one language only: `[{ line, reason, text }]`. */
export function untranslated(source, catalog) {
  const found = [];
  const add = (literal, reason, text) => found.push({ line: literal.line, reason, text: text.replace(/\s+/g, ' ').slice(0, 120) });
  for (const literal of literals(source)) {
    if (isMarkup(literal)) {
      for (const key of markupTexts(literal.text)) {
        if (Object.hasOwn(catalog, key)) { if (literal.kind === 'string' || !literal.tagged) add(literal, 'markup outside ui`…`', key); }
        else if (!CJK.test(key) && englishWords(key).length) add(literal, 'English in the markup', key);
        else if (CJK.test(key)) add(literal, 'no catalog row', key);
      }
      continue;
    }
    if (literal.calls.some(name => HANDLED.has(name))) continue;
    if (literal.kind === 'string' && CJK.test(literal.text) && !Object.hasOwn(catalog, literal.text)) { add(literal, 'no catalog row', literal.text); continue; }
    const shown = SHOWN.test(literal.before) || (literal.inTemplate && CHOSEN.test(literal.before));
    if (!shown || /="/.test(literal.text)) continue;
    if (CJK.test(literal.text)) add(literal, 'shown without t()', literal.text);
    else if (/[a-z] [a-z\u0001]|\u0001 [a-z]/i.test(literal.text) && englishWords(literal.text.replaceAll(HOLE, ' ')).length > 1) add(literal, 'English shown as is', literal.text);
  }
  return found;
}
