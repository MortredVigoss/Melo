import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';

const folder = new URL('../android/app/src/main/java/com/melo/android/', import.meta.url);
const files = (await readdir(folder, { recursive: true })).filter(name => name.endsWith('.kt'));
const sources = await Promise.all(files.map(async name => [name, await readFile(new URL(name, folder), 'utf8')]));

/** The arguments of every `Text(` call, with string contents left out. */
function textCalls(source) {
  const found = [];
  for (const match of source.matchAll(/(?<![\w.])Text\(/g)) {
    let depth = 1, quoted = false, args = '';
    for (let i = match.index + match[0].length; i < source.length; i++) {
      const c = source[i];
      if (c === '\\') { i++; continue; }
      if (c === '"') { quoted = !quoted; continue; }
      if (quoted) continue;
      if (c === '(') depth++;
      else if (c === ')' && --depth === 0) break;
      args += c;
    }
    found.push({ line: source.slice(0, match.index).split('\n').length, args });
  }
  return found;
}
const cutOff = source => textCalls(source).filter(({ args }) => /maxLines\s*=\s*1\b/.test(args) && !/overflow\s*=/.test(args)).map(({ line }) => line);

test('text kept on one line ends in an ellipsis', () => {
  assert.deepEqual(cutOff('Text("a (b", maxLines = 1)\nText(name, maxLines = 1, overflow = TextOverflow.Ellipsis)\nText(body, maxLines = 2)'), [1]);
  assert.deepEqual(sources.flatMap(([name, source]) => cutOff(source).map(line => `${name}:${line}`)), []);
});

test('Android uses the same names as the other clients', () => {
  // A "role" of a script parameter is a different thing from an Agent.
  const retired = /(?<!参数)角色|工作区|中枢|智能体/;
  const labels = sources.flatMap(([name, source]) => [...source.matchAll(/"((?:\\.|[^"\\])*)"/g)].filter(match => retired.test(match[1])).map(match => `${name}: ${match[1]}`));
  assert.deepEqual(labels, []);
});
