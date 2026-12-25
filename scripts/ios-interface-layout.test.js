import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';

const folder = new URL('../ios/Melo/', import.meta.url);
const files = (await readdir(folder)).filter(name => name.endsWith('.swift') && !name.includes('Verification'));
const sources = await Promise.all(files.map(async name => [name, await readFile(new URL(name, folder), 'utf8')]));

/** End of the bracketed group that opens at `start`, ignoring brackets inside string literals. */
function groupEnd(source, start) {
  let depth = 0, quoted = false;
  for (let i = start; i < source.length; i++) {
    const c = source[i];
    if (c === '\\') { i++; continue; }
    if (c === '"') { quoted = !quoted; continue; }
    if (quoted) continue;
    if ('({['.includes(c)) depth++;
    else if (')}]'.includes(c) && --depth === 0) return i + 1;
  }
  return source.length;
}

/** Every button with the source of its label and of the modifiers chained after it. */
function buttons(source) {
  const found = [];
  for (const match of source.matchAll(/\bButton\s*(?=[({])/g)) {
    let at = match.index + match[0].length, label = '', modifiers = '';
    for (let part; (part = /^\s*(label:\s*)?(?=[({])/.exec(source.slice(at, at + 200)));) {
      const open = at + part[0].length;
      if (source[open] === '(' && at !== match.index + match[0].length) break;
      at = groupEnd(source, open);
      if (part[1]) label = source.slice(open, at);
    }
    for (let part; (part = /^\s*\.\w+/.exec(source.slice(at, at + 200)));) {
      const from = at;
      at += part[0].length;
      while (/^\s*[({]/.test(source.slice(at, at + 40))) at = groupEnd(source, at + source.slice(at).search(/[({]/));
      modifiers += source.slice(from, at);
    }
    found.push({ line: source.slice(0, match.index).split('\n').length, label, modifiers });
  }
  return found;
}

function touchProblems(source) {
  const problems = [];
  for (const { line, label, modifiers } of buttons(source)) {
    // A frame outside a button adds empty space and leaves the area that answers to a finger as it was.
    if (/\.frame\(min(?:Width|Height):/.test(modifiers)) problems.push(`${line}: minimum size outside the label`);
    for (const size of label.matchAll(/minHeight:\s*(\d+)/g)) if (Number(size[1]) < 44) problems.push(`${line}: label is ${size[1]} pt high`);
    for (const size of label.matchAll(/Image\(systemName:[^)]*\)(?:\.(?!frame)\w+\([^)]*\))*\.frame\(width:\s*(\d+),\s*height:\s*(\d+)\)/g))
      if (Math.min(size[1], size[2]) < 44) problems.push(`${line}: icon is ${size[1]} x ${size[2]} pt`);
  }
  return problems;
}

test('buttons that set a touch size reach 44 pt inside their label', () => {
  assert.deepEqual(sources.flatMap(([name, source]) => touchProblems(source).map(problem => `${name}:${problem}`)), []);
});

test('the touch size check sees a small label, a small icon and a size set outside the button', () => {
  assert.equal(touchProblems('Button("a") { go() }.font(.caption).frame(minHeight: 44)').length, 1);
  assert.equal(touchProblems('Button { go() } label: { Text("a (b").frame(minHeight: 32) }').length, 1);
  assert.equal(touchProblems('Button { go() } label: { Image(systemName: "x").font(.caption).frame(width: 36, height: 44) }\n  .disabled(busy)').length, 1);
  assert.deepEqual(touchProblems('Button { go() } label: { Text("a").touchTarget() }.font(.caption)\nText("b").frame(minHeight: 20)'), []);
});

test('the smallest text follows the system text size', () => {
  const theme = sources.find(([name]) => name === 'MeloTheme.swift')[1];
  const fixed = new Map([...theme.matchAll(/static func (\w+)\(weight.*\.system\(size: ([\d.]+)/g)].map(match => [match[1], Number(match[2])]));
  assert.ok(fixed.size);
  const used = new Set(sources.flatMap(([, source]) => [...source.matchAll(/MeloType\.(\w+)\(/g)].map(match => match[1])));
  assert.deepEqual([...used].filter(name => fixed.get(name) <= 11), []);
});

test('page headings are written in the interface language', async () => {
  const catalog = JSON.parse(await readFile(new URL('Localizable.xcstrings', folder))).strings;
  const headings = sources.flatMap(([name, source]) => [...source.matchAll(/PageHeading\(eyebrow: "([^"]*)", title: "?([^",]*)/g)].map(match => ({ name, eyebrow: match[1], title: match[2] })));
  assert.ok(headings.length);
  for (const { name, eyebrow, title } of headings) {
    for (const language of ['zh-Hans', 'en', 'ja', 'ko', 'es']) assert.ok(catalog[eyebrow]?.localizations[language]?.stringUnit.value, `${name}: ${eyebrow} ${language}`);
    assert.notEqual(eyebrow, title, name);
  }
});
