// Bug audit 2026-10-18 U6: every `t('…')` literal in the desktop UI needs a
// five-language catalog row, otherwise other languages silently show Chinese.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { translations } from './translations.js';
import { LANGUAGES } from './i18n.js';
import { untranslated } from '../scripts/testSupport/ui-copy.mjs';

const dir = new URL('./', import.meta.url);
// t('literal') / t("literal") with optional whitespace; escaped quotes allowed.
const LITERAL = /\bt\(\s*(['"])((?:\\.|(?!\1).)*)\1/g;

export async function scanTranslationLiterals() {
  const found = new Map();
  // Recursive since architecture plan P2 moved page code into features/<name>/.
  for (const file of (await readdir(dir, { recursive: true })).sort()) {
    if (!file.endsWith('.js') || file.includes('.test.')) continue;
    const source = await readFile(new URL(file, dir), 'utf8');
    for (const match of source.matchAll(LITERAL)) {
      const key = match[2].replace(/\\(['"])/g, '$1');
      if (!found.has(key)) found.set(key, new Set());
      found.get(key).add(file);
    }
  }
  return found;
}

test('every t() literal in desktop-ui has a catalog row in all five languages', async () => {
  const found = await scanTranslationLiterals();
  assert.ok(found.size > 100, `scanner found ${found.size} literals; the regex probably broke`);
  const missing = [...found].filter(([key]) => !translations[key]).map(([key, files]) => `${[...files].join(',')}: ${key}`);
  assert.deepEqual(missing, [], 'add these rows to desktop-ui/translations.js and run node scripts/build-interface-languages.js');
  for (const [key] of found) for (const { id } of LANGUAGES) assert.ok(translations[key][id]?.trim(), `${id}: ${key}`);
});

test('placeholders in catalog rows match the Chinese source', () => {
  for (const [key, row] of Object.entries(translations)) {
    const expected = [...new Set(key.match(/\{\w+\}/g) || [])].sort();
    for (const { id } of LANGUAGES) {
      const actual = [...new Set(row[id].match(/\{\w+\}/g) || [])].sort();
      assert.deepEqual(actual, expected, `${id}: ${key}`);
    }
  }
});

// Text that never went through the catalog: a fixed string in markup, a message
// or a hover text shows in one language only, whichever language was chosen. The
// scanner is scripts/testSupport/ui-copy.mjs; it mirrors how i18n.js splits a
// `ui` template into text nodes and title / aria-label / placeholder / alt.
// Templates that build content rather than interface are left out, and so is the
// launch screen: a classic <script> drawn before any module (or the language)
// loads, so it cannot import the catalog.
const NOT_INTERFACE = /^(?:translations|interfaceLanguages|launchScreen|features\/agents\/agentDraft)\.js$|^(?:vendor|opening)\//;
// Read by code or by a developer, never drawn: the marker of a stored message, and errors for callers.
const INTERNAL = ['[工具轨迹]', '本轮失败', 'Saved page data is not available yet.', 'Unknown development action',
  'Clipboard unavailable', 'drawer not installed', 'three.js vendor assets not reachable:', 'globeFlight.js did not export a mount function'];

test('no text in desktop-ui is written in one language only', async () => {
  const found = [];
  for (const file of (await readdir(dir, { recursive: true })).sort()) {
    if (!file.endsWith('.js') || file.includes('.test.') || NOT_INTERFACE.test(file)) continue;
    for (const { line, reason, text } of untranslated(await readFile(new URL(file, dir), 'utf8'), translations)) {
      if (!INTERNAL.some(start => text.trim().startsWith(start)) && file !== 'features/registry.js') found.push(`${file}:${line} ${reason}: ${text}`);
    }
  }
  assert.deepEqual(found, [], 'write the text in Chinese inside t() or ui`…`, then add its row to desktop-ui/translations.js');
});

test('the check sees untranslated text and leaves names and code alone', () => {
  const catalog = { 保存: {}, '共 {0} 个': {} };
  const reasons = source => untranslated(source, catalog).map(row => row.reason);
  assert.deepEqual(reasons('const a = ui`<button title="Close it">保存</button><p>Not saved yet</p>`;'), ['English in the markup', 'English in the markup']);
  assert.deepEqual(reasons('notify({ level: "error", text: `Copied ${path} to the clipboard` });'), ['English shown as is']);
  assert.deepEqual(reasons("button.title = ready ? '保存' : t('保存');"), ['shown without t()']);
  assert.deepEqual(reasons('const a = ui`<p>没有译文</p>`; const b = `<b>保存</b>`;'), ['no catalog row', 'markup outside ui`…`']);
  assert.deepEqual(reasons([
    'const a = ui`<p class="card is-new">保存</p><b>OpenAI · Claude · API</b><code>melo.db</code><i>${escape(name)}</i>`;',
    "const b = t('保存'); // Not shown to anyone",
    "if (state === 'not saved yet') send({ kind: 'plain words here' });",
    'const c = ui`<span>共 ${rows.length} 个</span>`;',
  ].join('\n')), []);
});

test('no callback names its argument t and then translates with it', async () => {
  const found = [];
  for (const file of (await readdir(dir, { recursive: true })).sort()) {
    if (!file.endsWith('.js') || file.includes('.test.') || NOT_INTERFACE.test(file)) continue;
    const source = await readFile(new URL(file, dir), 'utf8');
    for (const match of source.matchAll(/\(\s*\(?t\)?\s*=>/g)) {
      let end = match.index + 1;
      for (let depth = 1; depth && end < source.length; end++) depth += { '(': 1, ')': -1 }[source[end]] || 0;
      if (/\bt\(\s*['"]/.test(source.slice(match.index, end))) found.push(`${file}: ${source.slice(match.index, match.index + 80)}`);
    }
  }
  assert.deepEqual(found, [], 't is the translation function; name the argument after what it is');
});

test('closing something and switching something off are two different texts', () => {
  assert.deepEqual(Object.values(translations['关闭']).slice(1), ['Close', '閉じる', '닫기', 'Cerrar']);
  assert.deepEqual(Object.values(translations['不开启']).slice(1), ['Off', 'オフ', '끔', 'Desactivado']);
});
